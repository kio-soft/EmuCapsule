import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import {
  REGIONS,
  VARIANT_TYPES,
  type Paginated,
} from "@emucapsule/shared";
import type { Prisma, Release, ReleaseRom } from "@prisma/client";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import {
  changedFields,
  contains,
  id,
  listQuery,
  lockFields,
  nullableText,
  paginated,
  parse,
  parsePatch,
  requiredText,
  search,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService, type Tx } from "../../prisma/prisma.service";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { StorageService } from "../storage/storage.service";

const region = vocabulary("region", REGIONS, "REGION_UNKNOWN");
const variantType = vocabulary(
  "variantType",
  VARIANT_TYPES,
  "VARIANT_TYPE_UNKNOWN",
);

const createSchema = z
  .object({
    title: requiredText,
    region,
    variantType,
    baseReleaseId: id.nullable().optional(),
    language: nullableText,
    revision: nullableText,
  })
  .strict();

const updateSchema = createSchema.partial();

const attachSchema = z
  .object({
    discNumber: z.number().int().min(1).max(100000).nullable().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    mergeDuplicates: z.boolean().optional(),
  })
  .strict();

interface ReleaseSummary {
  id: string;
  gameId: string;
  title: string;
  region: string;
  variantType: string;
  baseReleaseId: string | null;
  language: string | null;
  revision: string | null;
  romCount: number;
}

async function checkBase(
  tx: Tx,
  gameId: string,
  baseReleaseId: string | null | undefined,
  selfId?: string,
): Promise<void> {
  if (!baseReleaseId) return;
  const base = await tx.release.findUnique({ where: { id: baseReleaseId } });
  if (!base || base.gameId !== gameId) {
    throw new ApiError(
      422,
      "BASE_RELEASE_INVALID",
      "底本必须是同一游戏下已存在的发行",
      { baseReleaseId },
    );
  }
  const seen = new Set<string>();
  let current: string | null = baseReleaseId;
  while (current) {
    if (current === selfId || seen.has(current)) {
      throw new ApiError(
        422,
        "BASE_RELEASE_CYCLE",
        "底本不能指向自己或形成循环",
        { baseReleaseId },
      );
    }
    seen.add(current);
    const row: { baseReleaseId: string | null } | null =
      await tx.release.findUnique({
        where: { id: current },
        select: { baseReleaseId: true },
      });
    current = row?.baseReleaseId ?? null;
  }
}

@Controller()
export class ReleaseController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: StorageCleanupService,
    private readonly storage: StorageService,
  ) {}

  private async listWhere(
    query: QueryParams,
    gameId?: string,
  ): Promise<Paginated<ReleaseSummary>> {
    const { filters, page } = listQuery(query, {
      q: search,
      region: region.optional(),
      variantType: variantType.optional(),
      ...(gameId === undefined
        ? { gameId: id.optional(), platformId: id.optional() }
        : {}),
    } as const);
    const f = filters as {
      q?: string;
      region?: string;
      variantType?: string;
      gameId?: string;
      platformId?: string;
    };
    const where: Prisma.ReleaseWhereInput = {
      ...(gameId !== undefined ? { gameId } : f.gameId ? { gameId: f.gameId } : {}),
      ...(f.platformId ? { game: { platformId: f.platformId } } : {}),
      ...(f.region ? { region: f.region } : {}),
      ...(f.variantType ? { variantType: f.variantType } : {}),
      ...(f.q ? { title: contains(f.q) } : {}),
    };
    if (gameId !== undefined) {
      if (!(await this.prisma.game.findUnique({ where: { id: gameId } }))) {
        throw notFound("GAME", gameId);
      }
    }
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.release.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
        include: { _count: { select: { roms: true } } },
      }),
      this.prisma.release.count({ where }),
    ]);
    return paginated(
      rows.map((row) => ({
        id: row.id,
        gameId: row.gameId,
        title: row.title,
        region: row.region,
        variantType: row.variantType,
        baseReleaseId: row.baseReleaseId,
        language: row.language,
        revision: row.revision,
        romCount: row._count.roms,
      })),
      total,
      page,
    );
  }

  @Get("releases")
  list(@Query() query: QueryParams): Promise<Paginated<ReleaseSummary>> {
    return this.listWhere(query);
  }

  @Get("games/:gameId/releases")
  listForGame(
    @Param("gameId") gameId: string,
    @Query() query: QueryParams,
  ): Promise<Paginated<ReleaseSummary>> {
    return this.listWhere(query, gameId);
  }

  @Post("games/:gameId/releases")
  async create(
    @Param("gameId") gameId: string,
    @Body() body: unknown,
  ): Promise<Release> {
    const input = parse(createSchema, body);
    return this.prisma.write(async (tx) => {
      if (!(await tx.game.findUnique({ where: { id: gameId } }))) {
        throw notFound("GAME", gameId);
      }
      await checkBase(tx, gameId, input.baseReleaseId);
      return tx.release.create({ data: { ...input, gameId } });
    });
  }

  @Get("releases/:id")
  async get(@Param("id") id: string): Promise<Record<string, unknown>> {
    const release = await this.prisma.release.findUnique({
      where: { id },
      include: {
        roms: {
          include: { rom: true },
          orderBy: [
            { discNumber: { sort: "asc", nulls: "last" } },
            { sortOrder: "asc" },
            { rom: { fileName: "asc" } },
          ],
        },
        _count: { select: { cloudLinks: true } },
      },
    });
    if (!release) throw notFound("RELEASE", id);
    const { roms, _count, ...fields } = release;
    return {
      ...fields,
      roms: await Promise.all(roms.map(async (link) => ({
        id: link.rom.id,
        fileName: link.rom.fileName,
        fileNames: [
          ...new Set([
            link.rom.fileName,
            ...(link.rom.storageKey ? await this.storage.readRomFileNames(link.rom.storageKey) : []),
          ]),
        ],
        size: Number(link.rom.size),
        md5: link.rom.md5,
        sha1: link.rom.sha1,
        hasFile: Boolean(link.rom.storageKey),
        discNumber: link.discNumber,
        sortOrder: link.sortOrder,
      }))),
      cloudLinkCount: _count.cloudLinks,
    };
  }

  @Patch("releases/:id")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<Release> {
    const input = parsePatch(updateSchema, body);
    return this.prisma.write(async (tx) => {
      const release = await tx.release.findUnique({ where: { id } });
      if (!release) throw notFound("RELEASE", id);
      await checkBase(tx, release.gameId, input.baseReleaseId, id);
      return tx.release.update({
        where: { id },
        data: {
          ...input,
          userEditedFields: lockFields(
            release.userEditedFields,
            changedFields(release, input),
          ),
        },
      });
    });
  }

  @Delete("releases/:id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const release = await tx.release.findUnique({
        where: { id },
        include: {
          media: { select: { storageKey: true } },
          _count: { select: { variants: true } },
        },
      });
      if (!release) throw notFound("RELEASE", id);
      if (release._count.variants > 0) {
        throw new ApiError(
          409,
          "RELEASE_HAS_VARIANTS",
          "仍有其他发行以这个发行为底本，无法删除",
          { variantCount: release._count.variants },
        );
      }
      await tx.release.delete({ where: { id } });
      await this.cleanup.release(
        tx,
        release.media.map((media) => media.storageKey),
      );
    });
  }

  @Post("releases/:id/roms/:romId")
  async attach(
    @Param("id") id: string,
    @Param("romId") romId: string,
    @Body() body: unknown,
  ): Promise<ReleaseRom> {
    const input = parse(attachSchema, body);
    return this.prisma.write(async (tx) => {
      const release = await tx.release.findUnique({
        where: { id },
        include: { game: true },
      });
      if (!release) throw notFound("RELEASE", id);
      const rom = await tx.rom.findUnique({ where: { id: romId } });
      if (!rom) throw notFound("ROM", romId);
      if (release.game.platformId !== rom.platformId) {
        throw new ApiError(
          422,
          "PLATFORM_MISMATCH",
          "ROM 与发行不属于同一个平台",
          {
            releasePlatformId: release.game.platformId,
            romPlatformId: rom.platformId,
          },
        );
      }
      const existing = await tx.releaseRom.findUnique({
        where: { releaseId_romId: { releaseId: id, romId } },
      });
      if (existing) {
        throw new ApiError(
          409,
          "RELEASE_ROM_EXISTS",
          "这个发行已经关联了该 ROM",
        );
      }
      const link = await tx.releaseRom.create({
        data: {
          releaseId: id,
          romId,
          discNumber: input.discNumber ?? null,
          sortOrder: input.sortOrder ?? 0,
        },
      });
      if (input.mergeDuplicates && rom.storageKey) {
        await tx.rom.deleteMany({
          where: {
            id: { not: romId },
            platformId: rom.platformId,
            storageKey: rom.storageKey,
            releases: { none: {} },
            media: { none: {} },
            cloudLinks: { none: {} },
          },
        });
      }
      return link;
    });
  }

  @Delete("releases/:id/roms/:romId")
  @HttpCode(204)
  async detach(
    @Param("id") id: string,
    @Param("romId") romId: string,
  ): Promise<void> {
    await this.prisma.write(async (tx) => {
      if (!(await tx.release.findUnique({ where: { id } }))) {
        throw notFound("RELEASE", id);
      }
      const existing = await tx.releaseRom.findUnique({
        where: { releaseId_romId: { releaseId: id, romId } },
      });
      if (!existing) throw notFound("RELEASE_ROM", romId);
      await tx.releaseRom.delete({
        where: { releaseId_romId: { releaseId: id, romId } },
      });
    });
  }
}

@Module({ controllers: [ReleaseController] })
export class ReleaseModule {}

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
import type { Game, Prisma } from "@prisma/client";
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
  queryBoolean,
  queryInt,
  requiredText,
  search,
  text,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService, type Tx } from "../../prisma/prisma.service";
import { CloudLinkStorageService } from "../cloud-link/cloud-link-storage.service";
import { CloudLinkModule } from "../cloud-link/cloud-link.module";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { StorageService } from "../storage/storage.service";
import { selectCover } from "./cover";

const region = vocabulary("region", REGIONS, "REGION_UNKNOWN");

const GAME_SORTS = [
  "title-asc",
  "title-desc",
  "year-desc",
  "year-asc",
  "created-desc",
  "created-asc",
  "updated-desc",
] as const;

function gameOrder(
  sort: (typeof GAME_SORTS)[number],
): Prisma.GameOrderByWithRelationInput[] {
  switch (sort) {
    case "title-desc":
      return [{ sortTitle: "desc" }];
    case "year-desc":
      return [{ releaseYear: { sort: "desc", nulls: "last" } }, { sortTitle: "asc" }];
    case "year-asc":
      return [{ releaseYear: { sort: "asc", nulls: "last" } }, { sortTitle: "asc" }];
    case "created-desc":
      return [{ createdAt: "desc" }];
    case "created-asc":
      return [{ createdAt: "asc" }];
    case "updated-desc":
      return [{ updatedAt: "desc" }];
    default:
      return [{ sortTitle: "asc" }];
  }
}

const createSchema = z
  .object({
    title: requiredText,
    platformId: id,
    sortTitle: requiredText.optional(),
    description: nullableText,
    developer: nullableText,
    publisher: nullableText,
    releaseYear: z.number().int().min(0).max(9999).nullable().optional(),
  })
  .strict();

const updateSchema = createSchema.partial();

const deleteSchema = z
  .object({
    cascade: queryBoolean.optional(),
    deleteRoms: queryBoolean.optional(),
  })
  .strict()
  .refine((value) => !value.deleteRoms || value.cascade === true, {
    path: ["deleteRoms"],
    message: "deleteRoms 需要同时指定 cascade=true",
  });

export async function requirePlatform(tx: Tx, platformId: string): Promise<void> {
  if (!(await tx.platform.findUnique({ where: { id: platformId } }))) {
    throw notFound("PLATFORM", platformId);
  }
}

/** 删除与已删 ROM 共用同一存储文件、且没有关联发行、媒体或网盘链接的重复记录。 */
export async function deleteUnattachedDuplicates(
  tx: Tx,
  storageKeys: Array<string | null>,
): Promise<void> {
  const keys = [...new Set(storageKeys.filter((key): key is string => Boolean(key)))];
  if (keys.length === 0) return;
  await tx.rom.deleteMany({
    where: {
      storageKey: { in: keys },
      releases: { none: {} },
      media: { none: {} },
      cloudLinks: { none: {} },
    },
  });
}

interface GameListItem {
  id: string;
  title: string;
  platformId: string;
  releaseYear: number | null;
  coverMediaId: string | null;
  releaseCount: number;
}

@Controller("games")
export class GameController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: StorageCleanupService,
    private readonly cloudFiles: CloudLinkStorageService,
    private readonly storage: StorageService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams): Promise<Paginated<GameListItem>> {
    const { filters, page } = listQuery(query, {
      q: search,
      platformId: id.optional(),
      releaseYear: queryInt.optional(),
      developer: text.optional(),
      publisher: text.optional(),
      region: region.optional(),
      variantType: vocabulary("variantType", VARIANT_TYPES, "VARIANT_TYPE_UNKNOWN").optional(),
      preferredRegion: vocabulary("preferredRegion", REGIONS, "REGION_UNKNOWN").optional(),
      sort: vocabulary("sort", GAME_SORTS).optional(),
      groupBy: vocabulary("groupBy", ["platform"] as const).optional(),
    });
    const releaseFilter: Prisma.ReleaseWhereInput = {
      ...(filters.region ? { region: filters.region } : {}),
      ...(filters.variantType ? { variantType: filters.variantType } : {}),
    };
    const where: Prisma.GameWhereInput = {
      ...(filters.platformId ? { platformId: filters.platformId } : {}),
      ...(filters.releaseYear !== undefined
        ? { releaseYear: filters.releaseYear }
        : {}),
      ...(filters.developer ? { developer: contains(filters.developer) } : {}),
      ...(filters.publisher ? { publisher: contains(filters.publisher) } : {}),
      ...(Object.keys(releaseFilter).length > 0
        ? { releases: { some: releaseFilter } }
        : {}),
      ...(filters.q
        ? {
            OR: [
              { title: contains(filters.q) },
              { sortTitle: contains(filters.q) },
              { description: contains(filters.q) },
              { developer: contains(filters.q) },
              { publisher: contains(filters.q) },
              { releases: { some: { title: contains(filters.q) } } },
            ],
          }
        : {}),
    };
    const [games, total] = await this.prisma.$transaction([
      this.prisma.game.findMany({
        where,
        orderBy: [
          ...(filters.groupBy === "platform"
            ? [{ platform: { code: "asc" as const } }, { platformId: "asc" as const }]
            : []),
          ...gameOrder(filters.sort ?? "title-asc"),
          { id: "asc" },
        ],
        skip: page.skip,
        take: page.take,
        include: {
          _count: { select: { releases: true } },
          media: {
            where: { mediaType: "cover", status: "stored", storageKey: { not: null } },
            select: { id: true, region: true, source: true, createdAt: true },
          },
        },
      }),
      this.prisma.game.count({ where }),
    ]);
    return paginated(
      games.map((game) => ({
        id: game.id,
        title: game.title,
        platformId: game.platformId,
        releaseYear: game.releaseYear,
        coverMediaId: selectCover(game.media, filters.preferredRegion ?? "cn"),
        releaseCount: game._count.releases,
      })),
      total,
      page,
    );
  }

  @Post()
  async create(@Body() body: unknown): Promise<Game> {
    const input = parse(createSchema, body);
    return this.prisma.write(async (tx) => {
      await requirePlatform(tx, input.platformId);
      return tx.game.create({
        data: { ...input, sortTitle: input.sortTitle ?? input.title },
      });
    });
  }

  @Get(":id")
  async get(@Param("id") id: string): Promise<
    Game & {
      coverMediaId: string | null;
      releases: Array<{
        id: string;
        title: string;
        region: string;
        variantType: string;
        romCount: number;
      }>;
    }
  > {
    const game = await this.prisma.game.findUnique({
      where: { id },
      include: {
        releases: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          include: { _count: { select: { roms: true } } },
        },
        media: {
          where: { mediaType: "cover", status: "stored", storageKey: { not: null } },
          select: { id: true, region: true, source: true, createdAt: true },
        },
      },
    });
    if (!game) throw notFound("GAME", id);
    const { releases, media, ...fields } = game;
    return {
      ...fields,
      coverMediaId: selectCover(media),
      releases: releases.map((release) => ({
        id: release.id,
        title: release.title,
        region: release.region,
        variantType: release.variantType,
        romCount: release._count.roms,
      })),
    };
  }

  @Patch(":id")
  async update(@Param("id") id: string, @Body() body: unknown): Promise<Game> {
    const input = parsePatch(updateSchema, body);
    return this.prisma.write(async (tx) => {
      const game = await tx.game.findUnique({ where: { id } });
      if (!game) throw notFound("GAME", id);
      if (input.platformId !== undefined && input.platformId !== game.platformId) {
        await requirePlatform(tx, input.platformId);
        const mismatch = await tx.releaseRom.count({
          where: {
            release: { gameId: id },
            rom: { platformId: { not: input.platformId } },
          },
        });
        if (mismatch > 0) {
          throw new ApiError(
            422,
            "PLATFORM_MISMATCH",
            "游戏已关联其他平台的 ROM，无法更改平台",
          );
        }
      }
      const changed = changedFields(game, input);
      return tx.game.update({
        where: { id },
        data: {
          ...input,
          userEditedFields: lockFields(game.userEditedFields, changed),
        },
      });
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string, @Query() query: QueryParams): Promise<void> {
    const options = parse(deleteSchema, query);
    const deleted = await this.prisma.write(async (tx) => {
      const game = await tx.game.findUnique({
        where: { id },
        include: {
          _count: { select: { releases: true } },
          media: { select: { storageKey: true } },
        },
      });
      if (!game) throw notFound("GAME", id);
      const keys: Array<string | null> = game.media.map((media) => media.storageKey);
      const md5s: string[] = [];
      if (game._count.releases > 0) {
        if (!options.cascade) {
          throw new ApiError(409, "GAME_HAS_RELEASES", "这个游戏下仍有发行，无法删除", {
            releaseCount: game._count.releases,
          });
        }
        const releases = await tx.release.findMany({
          where: { gameId: id },
          select: {
            media: { select: { storageKey: true } },
            roms: { select: { romId: true } },
          },
        });
        for (const release of releases) {
          keys.push(...release.media.map((media) => media.storageKey));
        }
        // 底本引用限制删除，先解除同一游戏内的底本关系。
        await tx.release.updateMany({
          where: { gameId: id, baseReleaseId: { not: null } },
          data: { baseReleaseId: null },
        });
        await tx.release.deleteMany({ where: { gameId: id } });

        const romIds = [...new Set(releases.flatMap((r) => r.roms.map((link) => link.romId)))];
        if (options.deleteRoms && romIds.length > 0) {
          const roms = await tx.rom.findMany({
            where: { id: { in: romIds }, releases: { none: {} } },
            select: { id: true, storageKey: true, md5: true, media: { select: { storageKey: true } } },
          });
          if (roms.length > 0) {
            await tx.rom.deleteMany({ where: { id: { in: roms.map((rom) => rom.id) } } });
            for (const rom of roms) {
              keys.push(rom.storageKey, ...rom.media.map((media) => media.storageKey));
              if (rom.md5) md5s.push(rom.md5);
            }
            await deleteUnattachedDuplicates(tx, roms.map((rom) => rom.storageKey));
          }
        }
      }
      await tx.game.delete({ where: { id } });
      await this.cleanup.release(tx, keys);
      return { keys, md5s };
    });
    for (const md5 of new Set(deleted.md5s)) {
      if ((await this.prisma.rom.count({ where: { md5 } })) === 0) {
        await this.storage.removeRomPaths(md5);
      }
    }
    for (const key of new Set(deleted.keys.filter((key): key is string => Boolean(key)))) {
      await this.cloudFiles.syncStorageKey(key);
    }
  }
}

@Module({ imports: [CloudLinkModule], controllers: [GameController] })
export class GameModule {}

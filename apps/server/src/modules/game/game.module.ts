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
  queryInt,
  requiredText,
  search,
  text,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService, type Tx } from "../../prisma/prisma.service";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { CatalogService } from "../catalog/catalog.service";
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

export async function requirePlatform(tx: Tx, platformId: string): Promise<void> {
  if (!(await tx.platform.findUnique({ where: { id: platformId } }))) {
    throw notFound("PLATFORM", platformId);
  }
}

interface GameListItem {
  id: string;
  title: string;
  platformId: string;
  releaseYear: number | null;
  coverMediaId: string | null;
  releaseCount: number;
  hasRom: boolean;
  hasCloudLink: boolean;
  catalogName: string | null;
}

const visibleRelease: Prisma.ReleaseWhereInput = { catalogHidden: false };
const romRelease: Prisma.ReleaseWhereInput = {
  catalogHidden: false,
  roms: { some: { rom: { storageKey: { not: null } } } },
};
const linkRelease: Prisma.ReleaseWhereInput = {
  catalogHidden: false,
  OR: [
    { cloudLinks: { some: {} } },
    { roms: { some: { rom: { cloudLinks: { some: {} } } } } },
  ],
};

@Controller("games")
export class GameController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: StorageCleanupService,
    private readonly catalog: CatalogService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams): Promise<Paginated<GameListItem>> {
    await this.catalog.sync();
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
      availability: vocabulary("availability", ["available", "missing"] as const).optional(),
    });
    const releaseFilter: Prisma.ReleaseWhereInput = {
      ...(filters.region ? { region: filters.region } : {}),
      ...(filters.variantType ? { variantType: filters.variantType } : {}),
    };
    const conditions: Prisma.GameWhereInput[] = [
      {
        OR: [
          { catalogHidden: false },
          { releases: { some: { catalogKey: null } } },
        ],
      },
    ];
    if (filters.availability === "available") {
      conditions.push({
        OR: [{ releases: { some: romRelease } }, { releases: { some: linkRelease } }],
      });
    } else if (filters.availability === "missing") {
      conditions.push({
        releases: { none: { OR: [romRelease, linkRelease] } },
      });
    }
    const where: Prisma.GameWhereInput = {
      AND: conditions,
      ...(filters.platformId ? { platformId: filters.platformId } : {}),
      ...(filters.releaseYear !== undefined
        ? { releaseYear: filters.releaseYear }
        : {}),
      ...(filters.developer ? { developer: contains(filters.developer) } : {}),
      ...(filters.publisher ? { publisher: contains(filters.publisher) } : {}),
      ...(Object.keys(releaseFilter).length > 0
        ? { releases: { some: { ...releaseFilter, ...visibleRelease } } }
        : {}),
      ...(filters.q
        ? {
            OR: [
              { title: contains(filters.q) },
              { sortTitle: contains(filters.q) },
              { description: contains(filters.q) },
              { developer: contains(filters.q) },
              { publisher: contains(filters.q) },
              { releases: { some: { title: contains(filters.q), catalogHidden: false } } },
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
          _count: { select: { releases: { where: visibleRelease } } },
          releases: {
            where: { catalogKey: { not: null }, catalogHidden: false },
            select: { title: true },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
          media: {
            where: { mediaType: "cover", status: "stored", storageKey: { not: null } },
            select: { id: true, region: true, source: true, createdAt: true },
          },
        },
      }),
      this.prisma.game.count({ where }),
    ]);
    const ids = games.map((game) => game.id);
    const [withRoms, withLinks] = ids.length
      ? await Promise.all([
          this.prisma.release.findMany({
            where: { gameId: { in: ids }, ...romRelease },
            select: { gameId: true },
            distinct: ["gameId"],
          }),
          this.prisma.release.findMany({
            where: { gameId: { in: ids }, ...linkRelease },
            select: { gameId: true },
            distinct: ["gameId"],
          }),
        ])
      : [[], []];
    const romGames = new Set(withRoms.map((release) => release.gameId));
    const linkGames = new Set(withLinks.map((release) => release.gameId));
    return paginated(
      games.map((game) => ({
        id: game.id,
        title: game.title,
        platformId: game.platformId,
        releaseYear: game.releaseYear,
        coverMediaId: selectCover(game.media, filters.preferredRegion ?? "cn"),
        releaseCount: game._count.releases,
        hasRom: romGames.has(game.id),
        hasCloudLink: linkGames.has(game.id),
        catalogName: game.releases[0]?.title ?? null,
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
    await this.catalog.sync();
    const resolvedId = await this.catalog.resolveGameId(id);
    const game = await this.prisma.game.findUnique({
      where: { id: resolvedId },
      include: {
        releases: {
          where: visibleRelease,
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
  async remove(@Param("id") id: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const game = await tx.game.findUnique({
        where: { id },
        include: {
          _count: { select: { releases: true } },
          media: { select: { storageKey: true } },
        },
      });
      if (!game) throw notFound("GAME", id);
      if (game._count.releases > 0) {
        throw new ApiError(409, "GAME_HAS_RELEASES", "这个游戏下仍有发行，无法删除", {
          releaseCount: game._count.releases,
        });
      }
      await tx.game.delete({ where: { id } });
      await this.cleanup.release(
        tx,
        game.media.map((media) => media.storageKey),
      );
    });
  }
}

@Module({ controllers: [GameController] })
export class GameModule {}

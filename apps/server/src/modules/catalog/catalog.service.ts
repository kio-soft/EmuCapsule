import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Prisma } from "@prisma/client";
import { ApiError } from "../../common/errors";
import { PrismaService, type Tx } from "../../prisma/prisma.service";
import { parseCatalog, type CatalogEntry, type CatalogGame } from "./catalog-parser";

const KNOWN_PLATFORMS: Record<string, { name: string; manufacturer: string }> = {
  fc: { name: "FC", manufacturer: "Nintendo" },
  snes: { name: "SFC", manufacturer: "Nintendo" },
  md: { name: "MD", manufacturer: "Sega" },
  gb: { name: "GB", manufacturer: "Nintendo" },
  ps1: { name: "PlayStation", manufacturer: "Sony" },
};

const ALIASES: Record<string, string> = {
  "nintendo - nintendo entertainment system": "fc",
  "nintendo - super nintendo entertainment system": "snes",
};

function key(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function entryKey(code: string, entry: CatalogEntry): string {
  return entry.occurrence === 0
    ? key(code, "release", entry.nameEn)
    : key(code, "release", entry.nameEn, String(entry.occurrence));
}

function chunks<T>(items: T[], size = 1000): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);
  private readonly directory: string;
  private readonly enabled: boolean;
  private readonly customDirectory: boolean;
  private lastHash = "";
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    const catalog = config.getOrThrow<{
      directory: string;
      enabled: boolean;
      custom: boolean;
    }>("catalog");
    this.directory = catalog.directory;
    this.enabled = catalog.enabled;
    this.customDirectory = catalog.custom;
  }

  sync(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const run = this.queue.then(() => this.run());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async run(): Promise<void> {
    const catalogs = new Map<string, CatalogGame[]>();
    const hash = createHash("sha256");
    let files: string[];
    try {
      files = (await fs.readdir(this.directory, { withFileTypes: true }))
        .filter((file) => file.isFile() && file.name.toLowerCase().endsWith(".csv"))
        .map((file) => file.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !this.customDirectory) {
        files = [];
      } else {
        throw new ApiError(503, "CATALOG_UNAVAILABLE", "无法读取游戏清单配置目录");
      }
    }

    for (const file of files) {
      const stem = file.slice(0, -4);
      const lower = stem.toLowerCase();
      const code = Object.prototype.hasOwnProperty.call(ALIASES, lower)
        ? ALIASES[lower]!
        : lower;
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(code)) {
        throw new ApiError(
          422,
          "CATALOG_INVALID",
          `游戏清单 ${file} 的文件名必须是平台 code，例如 fc.csv`,
        );
      }
      if (catalogs.has(code)) {
        throw new ApiError(422, "CATALOG_INVALID", `平台 ${code} 存在多个游戏清单文件`);
      }
      let content: Buffer;
      try {
        content = await fs.readFile(path.join(this.directory, file));
      } catch {
        throw new ApiError(503, "CATALOG_UNAVAILABLE", `无法读取游戏清单 ${file}`);
      }
      hash.update(JSON.stringify([file, content.length]));
      hash.update(content);
      try {
        catalogs.set(code, parseCatalog(content));
      } catch (error) {
        const message = error instanceof Error ? error.message : "格式不正确";
        throw new ApiError(422, "CATALOG_INVALID", `游戏清单 ${file}：${message}`);
      }
    }

    const digest = hash.digest("hex");
    if (digest === this.lastHash) return;

    await this.prisma.write(async (tx) => {
      await this.splitLegacyGames(tx, catalogs);
      const existingGames = await tx.game.findMany({
        where: { catalogKey: { not: null } },
      });
      const existingReleases = await tx.release.findMany({
        where: { catalogKey: { not: null } },
      });
      const gameByKey = new Map(existingGames.map((game) => [game.catalogKey!, game]));
      const releaseByKey = new Map(
        existingReleases.map((release) => [release.catalogKey!, release]),
      );
      const activeGames = new Set<string>();
      const activeReleases = new Set<string>();
      const newGames: Prisma.GameCreateManyInput[] = [];
      const newReleases: Prisma.ReleaseCreateManyInput[] = [];
      const restoreReleases: string[] = [];

      for (const [code, games] of catalogs) {
        let platform = await tx.platform.findUnique({ where: { code } });
        if (!platform) {
          const known = Object.prototype.hasOwnProperty.call(KNOWN_PLATFORMS, code)
            ? KNOWN_PLATFORMS[code]
            : undefined;
          platform = await tx.platform.create({
            data: {
              code,
              name: known?.name ?? code.toUpperCase(),
              manufacturer: known?.manufacturer ?? null,
            },
          });
        }

        for (const item of games) {
          const entry = item.entries[0]!;
          const releaseKey = entryKey(code, entry);
          const gameKey = `row:${releaseKey}`;
          activeGames.add(gameKey);
          activeReleases.add(releaseKey);
          let gameId: string;
          const existing = gameByKey.get(gameKey);
          if (existing) {
            gameId = existing.id;
            const data: Prisma.GameUpdateInput = {};
            if (existing.catalogHidden) data.catalogHidden = false;
            if (existing.catalogTitle !== item.title) {
              data.catalogTitle = item.title;
              if (
                existing.catalogOwned &&
                existing.title === existing.catalogTitle &&
                !existing.userEditedFields.includes("title")
              ) {
                data.title = item.title;
              }
            }
            if (Object.keys(data).length > 0) {
              await tx.game.update({ where: { id: gameId }, data });
            }
          } else {
            gameId = `catg_${releaseKey.slice(0, 32)}`;
            newGames.push({
              id: gameId,
              platformId: platform.id,
              title: item.title,
              sortTitle: entry.nameEn,
              catalogKey: gameKey,
              catalogOwned: true,
              catalogTitle: item.title,
            });
          }

          const release = releaseByKey.get(releaseKey);
          if (release) {
            if (release.catalogHidden) {
              restoreReleases.push(release.id);
            }
            continue;
          }
          newReleases.push({
            id: `catr_${releaseKey.slice(0, 32)}`,
            gameId,
            title: entry.nameEn,
            region: entry.region,
            variantType: entry.variantType,
            language: entry.language,
            revision: entry.revision,
            catalogKey: releaseKey,
          });
        }
      }

      for (const batch of chunks(newGames)) {
        await tx.game.createMany({ data: batch });
      }
      for (const batch of chunks(newReleases)) {
        await tx.release.createMany({ data: batch });
      }

      for (const batch of chunks(restoreReleases)) {
        await tx.release.updateMany({
          where: { id: { in: batch } },
          data: { catalogHidden: false },
        });
      }

      const hideReleases = existingReleases
        .filter((release) => !release.catalogHidden && !activeReleases.has(release.catalogKey!))
        .map((release) => release.id);
      for (const batch of chunks(hideReleases)) {
        await tx.release.updateMany({
          where: { id: { in: batch } },
          data: { catalogHidden: true },
        });
      }

      const hideGames = existingGames
        .filter(
          (game) =>
            game.catalogOwned &&
            !game.catalogHidden &&
            !activeGames.has(game.catalogKey!),
        )
        .map((game) => game.id);
      for (const batch of chunks(hideGames)) {
        await tx.game.updateMany({
          where: { id: { in: batch } },
          data: { catalogHidden: true },
        });
      }

      if (newGames.length || newReleases.length || hideGames.length || hideReleases.length) {
        this.logger.log(
          `游戏清单已同步：新增 ${newGames.length} 款游戏、${newReleases.length} 个发行，隐藏 ${hideGames.length} 款游戏、${hideReleases.length} 个发行`,
        );
      }
    });
    this.lastHash = digest;
  }

  /** 将旧版按游戏合并的清单记录拆成每行一个游戏，保留发行及其关联数据。 */
  private async splitLegacyGames(
    tx: Tx,
    catalogs: Map<string, CatalogGame[]>,
  ): Promise<void> {
    const legacy = await tx.game.findMany({
      where: {
        catalogKey: { not: null },
        NOT: { catalogKey: { startsWith: "row:" } },
      },
      include: {
        releases: {
          where: { catalogKey: { not: null } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        },
      },
    });
    if (legacy.length === 0) return;

    const entries = new Map<string, { item: CatalogGame; order: number }>();
    let order = 0;
    for (const [code, games] of catalogs) {
      for (const item of games) {
        entries.set(entryKey(code, item.entries[0]!), { item, order: order++ });
      }
    }

    const updates: Array<{
      id: string;
      catalogKey: string;
      title: string;
      catalogTitle: string | null;
      sortTitle: string;
    }> = [];
    const created: Prisma.GameCreateManyInput[] = [];
    const moves: Array<{ id: string; gameId: string }> = [];

    for (const game of legacy) {
      const releases = [...game.releases].sort((a, b) => {
        if (a.catalogHidden !== b.catalogHidden) return a.catalogHidden ? 1 : -1;
        return (
          (entries.get(a.catalogKey!)?.order ?? Number.MAX_SAFE_INTEGER) -
          (entries.get(b.catalogKey!)?.order ?? Number.MAX_SAFE_INTEGER)
        );
      });
      const first = releases[0];
      if (!first) {
        updates.push({
          id: game.id,
          catalogKey: `row:legacy:${game.id}`,
          title: game.title,
          catalogTitle: game.catalogTitle,
          sortTitle: game.sortTitle,
        });
        continue;
      }

      for (const [index, release] of releases.entries()) {
        const item = entries.get(release.catalogKey!)?.item;
        const catalogKey = `row:${release.catalogKey!}`;
        if (index === 0) {
          const title = item?.title ?? game.catalogTitle ?? game.title;
          const canRename =
            game.catalogOwned &&
            game.title === game.catalogTitle &&
            !game.userEditedFields.includes("title");
          updates.push({
            id: game.id,
            catalogKey,
            title: canRename ? title : game.title,
            catalogTitle: title,
            sortTitle:
              game.catalogOwned &&
              !game.userEditedFields.includes("sortTitle") &&
              release.title.startsWith(game.sortTitle)
                ? release.title
                : game.sortTitle,
          });
        } else {
          const id = `catg_${release.catalogKey!.slice(0, 32)}`;
          const title = item?.title ?? release.title;
          created.push({
            id,
            platformId: game.platformId,
            title,
            sortTitle: release.title,
            description: game.description,
            developer: game.developer,
            publisher: game.publisher,
            releaseYear: game.releaseYear,
            userEditedFields: game.userEditedFields.filter(
              (field) => !["title", "sortTitle", "platformId"].includes(field),
            ),
            catalogKey,
            catalogOwned: true,
            catalogHidden: release.catalogHidden,
            catalogTitle: title,
          });
          moves.push({ id: release.id, gameId: id });
        }
      }
    }

    for (const batch of chunks(updates)) {
      await tx.$executeRaw`
        UPDATE "Game" AS g
        SET "catalogKey" = v."catalogKey",
            "title" = v."title",
            "catalogTitle" = v."catalogTitle",
            "sortTitle" = v."sortTitle"
        FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
          AS v(id text, "catalogKey" text, title text, "catalogTitle" text, "sortTitle" text)
        WHERE g.id = v.id
      `;
    }
    for (const batch of chunks(created)) {
      await tx.game.createMany({ data: batch });
    }
    for (const batch of chunks(moves)) {
      const ids = batch.map((move) => move.id);
      await tx.release.updateMany({
        where: { OR: [{ id: { in: ids } }, { baseReleaseId: { in: ids } }], baseReleaseId: { not: null } },
        data: { baseReleaseId: null },
      });
      await tx.$executeRaw`
        UPDATE "Release" AS r
        SET "gameId" = v."gameId"
        FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
          AS v(id text, "gameId" text)
        WHERE r.id = v.id
      `;
    }
    this.logger.log(`游戏清单已按行拆分：新增 ${created.length} 个独立游戏条目`);
  }
}

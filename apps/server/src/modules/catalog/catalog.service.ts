import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma, type Game, type MediaAsset, type Release } from "@prisma/client";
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

interface Group {
  gameKey: string;
  platformId: string;
  title: string;
  base: string;
  items: Array<{ entry: CatalogEntry; releaseKey: string }>;
  gameId: string;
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
      const groups = new Map<string, Group>();
      const activeReleases = new Set<string>();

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
          for (const entry of item.entries) {
            const releaseKey = entryKey(code, entry);
            const gameKey = entry.nameCn
              ? `cn:${key(code, "chinese-name", entry.nameCn)}`
              : `row:${releaseKey}`;
            activeReleases.add(releaseKey);
            let group = groups.get(gameKey);
            if (!group) {
              group = {
                gameKey,
                platformId: platform.id,
                title: entry.nameCn || entry.base,
                base: entry.base,
                items: [],
                gameId: "",
              };
              groups.set(gameKey, group);
            }
            group.items.push({ entry, releaseKey });
          }
        }
      }

      const existingGames = await tx.game.findMany({
        where: { catalogKey: { not: null } },
      });
      const existingReleases = await tx.release.findMany({
        where: { game: { catalogKey: { not: null } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const gameById = new Map(existingGames.map((game) => [game.id, { ...game }]));
      const gameByKey = new Map(existingGames.map((game) => [game.catalogKey!, game.id]));
      const releaseByKey = new Map(
        existingReleases
          .filter((release) => release.catalogKey !== null)
          .map((release) => [release.catalogKey!, release]),
      );
      const releasesByGame = new Map<string, Release[]>();
      for (const release of existingReleases) {
        const list = releasesByGame.get(release.gameId);
        if (list) list.push(release);
        else releasesByGame.set(release.gameId, [release]);
      }

      const claimed = new Set<string>();
      for (const group of groups.values()) {
        const existingId = gameByKey.get(group.gameKey);
        if (existingId) {
          group.gameId = existingId;
          claimed.add(existingId);
        }
      }

      // 优先复用已有游戏，保留游戏编号和用户补充的资料。
      for (const group of groups.values()) {
        if (group.gameId) continue;
        const candidates: Game[] = [];
        for (const item of group.items) {
          const release = releaseByKey.get(item.releaseKey);
          if (!release || claimed.has(release.gameId)) continue;
          const game = gameById.get(release.gameId);
          if (game && !isMerged(game)) candidates.push(game);
        }
        const candidate =
          candidates.find((game) => !game.catalogHidden && game.platformId === group.platformId) ??
          candidates.find((game) => game.platformId === group.platformId) ??
          candidates[0];
        if (candidate) {
          group.gameId = candidate.id;
          claimed.add(candidate.id);
        }
      }

      const newGames: Prisma.GameCreateManyInput[] = [];
      const newReleases: Prisma.ReleaseCreateManyInput[] = [];
      const restoreReleases: string[] = [];
      const destination = new Map<string, string>();

      for (const group of groups.values()) {
        if (group.gameId) {
          const game = gameById.get(group.gameId)!;
          const changedKey = game.catalogKey !== group.gameKey;
          game.catalogKey = group.gameKey;
          game.catalogHidden = false;
          if (game.catalogTitle !== group.title) {
            if (
              game.catalogOwned &&
              game.title === game.catalogTitle &&
              !game.userEditedFields.includes("title")
            ) {
              game.title = group.title;
            }
            game.catalogTitle = group.title;
          }
          if (
            changedKey &&
            game.catalogOwned &&
            !game.userEditedFields.includes("sortTitle")
          ) {
            const own = releasesByGame.get(game.id) ?? [];
            if (own.some((release) => release.title === game.sortTitle)) {
              game.sortTitle = group.items[0]!.entry.nameCn
                ? group.base
                : group.items[0]!.entry.nameEn;
            }
          }
        } else {
          group.gameId = `catg_${randomUUID().replace(/-/g, "")}`;
          const first = group.items[0]!.entry;
          newGames.push({
            id: group.gameId,
            platformId: group.platformId,
            title: group.title,
            sortTitle: first.nameCn ? group.base : first.nameEn,
            catalogKey: group.gameKey,
            catalogOwned: true,
            catalogTitle: group.title,
          });
        }

        for (const item of group.items) {
          const release = releaseByKey.get(item.releaseKey);
          if (release) {
            destination.set(release.id, group.gameId);
            if (release.catalogHidden) restoreReleases.push(release.id);
            continue;
          }
          newReleases.push({
            id: `catr_${item.releaseKey.slice(0, 32)}`,
            gameId: group.gameId,
            title: item.entry.nameEn,
            region: item.entry.region,
            variantType: item.entry.variantType,
            language: item.entry.language,
            revision: item.entry.revision,
            catalogKey: item.releaseKey,
          });
        }
      }

      // 原游戏中的条目全部归入其他游戏时，连同手工发行、媒体和资料一起合并。
      const merged = new Map<string, string>();
      for (const group of groups.values()) {
        for (const item of group.items) {
          const release = releaseByKey.get(item.releaseKey);
          if (!release) continue;
          const source = gameById.get(release.gameId);
          if (!source || claimed.has(source.id) || merged.has(source.id)) continue;
          merged.set(source.id, group.gameId);
        }
      }

      for (const [sourceId, targetId] of merged) {
        for (const release of releasesByGame.get(sourceId) ?? []) {
          if (!destination.has(release.id)) destination.set(release.id, targetId);
        }
      }

      const newGameIds = new Map(newGames.map((game) => [game.id!, game]));
      const platformOf = (gameId: string): string | undefined =>
        gameById.get(gameId)?.platformId ?? newGameIds.get(gameId)?.platformId;

      // 用户手工更改过平台的游戏保留原位置，避免 ROM 与游戏平台不一致。
      const preservedGames = new Set<string>();
      for (const release of existingReleases) {
        const targetId = destination.get(release.id);
        if (
          targetId &&
          targetId !== release.gameId &&
          platformOf(targetId) !== platformOf(release.gameId)
        ) {
          preservedGames.add(release.gameId);
        }
      }
      for (const release of existingReleases) {
        if (!preservedGames.has(release.gameId)) continue;
        const targetId = destination.get(release.id);
        if (
          merged.has(release.gameId) ||
          (targetId && platformOf(targetId) !== platformOf(release.gameId))
        ) {
          destination.delete(release.id);
        }
      }
      for (const gameId of preservedGames) {
        merged.delete(gameId);
      }

      for (const batch of chunks(newGames)) {
        await tx.game.createMany({ data: batch });
      }

      const moves = existingReleases
        .filter((release) => {
          const targetId = destination.get(release.id);
          return targetId !== undefined && targetId !== release.gameId;
        })
        .map((release) => ({ id: release.id, gameId: destination.get(release.id)! }));

      if (moves.length > 0) {
        const releaseById = new Map(existingReleases.map((release) => [release.id, release]));
        const clearBase: string[] = [];
        for (const release of existingReleases) {
          if (!release.baseReleaseId) continue;
          const base = releaseById.get(release.baseReleaseId);
          if (!base) continue;
          const ownTarget = destination.get(release.id) ?? release.gameId;
          const baseTarget = destination.get(base.id) ?? base.gameId;
          if (ownTarget !== baseTarget) clearBase.push(release.id);
        }
        for (const batch of chunks(clearBase)) {
          await tx.release.updateMany({
            where: { id: { in: batch } },
            data: { baseReleaseId: null },
          });
        }
        for (const batch of chunks(moves)) {
          await tx.$executeRaw`
            UPDATE "Release" AS r
            SET "gameId" = v."gameId"
            FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
              AS v(id text, "gameId" text)
            WHERE r.id = v.id
          `;
          await tx.$executeRaw`
            UPDATE "ScrapeItem" AS s
            SET "gameId" = v."gameId"
            FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
              AS v(id text, "gameId" text)
            WHERE s.scope = 'release' AND s."targetId" = v.id
          `;
        }
      }

      for (const [sourceId, targetId] of merged) {
        const source = gameById.get(sourceId)!;
        const target = gameById.get(targetId);
        if (target) {
          mergeMetadata(target, source);
        } else {
          const created = newGameIds.get(targetId)!;
          const combined = {
            ...source,
            id: targetId,
            platformId: created.platformId,
            title: created.title,
            sortTitle: created.sortTitle,
            description: null,
            developer: null,
            publisher: null,
            releaseYear: null,
            userEditedFields: [],
            catalogKey: created.catalogKey ?? null,
            catalogOwned: true,
            catalogHidden: false,
            catalogTitle: created.catalogTitle ?? null,
          } satisfies Game;
          mergeMetadata(combined, source);
          gameById.set(targetId, combined);
        }
        source.catalogKey = `merged:${targetId}:${source.id}`;
        source.catalogHidden = true;
        source.catalogOwned = true;
      }

      if (merged.size > 0) {
        await this.moveGameData(tx, merged, releasesByGame, destination);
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
        .filter(
          (release) =>
            release.catalogKey !== null &&
            !release.catalogHidden &&
            !activeReleases.has(release.catalogKey),
        )
        .map((release) => release.id);
      for (const batch of chunks(hideReleases)) {
        await tx.release.updateMany({
          where: { id: { in: batch } },
          data: { catalogHidden: true },
        });
      }

      let hiddenCount = 0;
      for (const game of gameById.values()) {
        if (
          game.catalogOwned &&
          !game.catalogHidden &&
          !claimed.has(game.id) &&
          !newGameIds.has(game.id) &&
          !preservedGames.has(game.id)
        ) {
          game.catalogHidden = true;
          hiddenCount++;
        }
      }

      const original = new Map(existingGames.map((game) => [game.id, game]));
      const updates = [...gameById.values()].filter((game) => {
        const before = original.get(game.id);
        if (!before) return true;
        return (
          before.catalogKey !== game.catalogKey ||
          before.catalogHidden !== game.catalogHidden ||
          before.catalogOwned !== game.catalogOwned ||
          before.catalogTitle !== game.catalogTitle ||
          before.title !== game.title ||
          before.sortTitle !== game.sortTitle ||
          before.description !== game.description ||
          before.developer !== game.developer ||
          before.publisher !== game.publisher ||
          before.releaseYear !== game.releaseYear ||
          before.userEditedFields.join("\n") !== game.userEditedFields.join("\n")
        );
      });
      for (const batch of chunks(updates)) {
        const data = batch.map((game) => ({
          id: game.id,
          catalogKey: game.catalogKey,
          catalogHidden: game.catalogHidden,
          catalogOwned: game.catalogOwned,
          catalogTitle: game.catalogTitle,
          title: game.title,
          sortTitle: game.sortTitle,
          description: game.description,
          developer: game.developer,
          publisher: game.publisher,
          releaseYear: game.releaseYear,
          userEditedFields: game.userEditedFields,
        }));
        await tx.$executeRaw`
          UPDATE "Game" AS g
          SET "catalogKey" = v."catalogKey",
              "catalogHidden" = v."catalogHidden",
              "catalogOwned" = v."catalogOwned",
              "catalogTitle" = v."catalogTitle",
              "title" = v."title",
              "sortTitle" = v."sortTitle",
              "description" = v."description",
              "developer" = v."developer",
              "publisher" = v."publisher",
              "releaseYear" = v."releaseYear",
              "userEditedFields" = ARRAY(
                SELECT jsonb_array_elements_text(v."userEditedFields")
              ),
              "updatedAt" = CURRENT_TIMESTAMP
          FROM jsonb_to_recordset(${JSON.stringify(data)}::jsonb)
            AS v(
              id text,
              "catalogKey" text,
              "catalogHidden" boolean,
              "catalogOwned" boolean,
              "catalogTitle" text,
              title text,
              "sortTitle" text,
              description text,
              developer text,
              publisher text,
              "releaseYear" integer,
              "userEditedFields" jsonb
            )
          WHERE g.id = v.id
        `;
      }

      if (
        newGames.length ||
        newReleases.length ||
        hiddenCount ||
        hideReleases.length ||
        moves.length
      ) {
        this.logger.log(
          `游戏清单已同步：新增 ${newGames.length} 款游戏、${newReleases.length} 个发行，移动 ${moves.length} 个发行，合并 ${merged.size} 个旧条目，隐藏 ${hiddenCount} 款游戏、${hideReleases.length} 个发行`,
        );
      }
    });
    this.lastHash = digest;
  }

  /** 旧详情链接指向合并后的游戏。 */
  async resolveGameId(id: string): Promise<string> {
    let current = id;
    const seen = new Set<string>([id]);
    while (true) {
      const game = await this.prisma.game.findUnique({
        where: { id: current },
        select: { catalogKey: true },
      });
      const catalogKey = game?.catalogKey;
      if (!catalogKey?.startsWith("merged:")) return current;
      const target = catalogKey.split(":")[1];
      if (!target || seen.has(target)) return current;
      const exists = await this.prisma.game.findUnique({
        where: { id: target },
        select: { id: true },
      });
      if (!exists) return current;
      seen.add(target);
      current = target;
    }
  }

  private async moveGameData(
    tx: Tx,
    merged: Map<string, string>,
    releasesByGame: Map<string, Release[]>,
    destination: Map<string, string>,
  ): Promise<void> {
    const mapping = [...merged].map(([source, target]) => ({ source, target }));
    const sourceIds = new Set(merged.keys());
    const targetIds = new Set(merged.values());

    const media = await tx.mediaAsset.findMany({
      where: {
        OR: [
          { game: { catalogKey: { not: null } } },
          { release: { game: { catalogKey: { not: null } } } },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const mediaKey = (
      owner: string,
      item: { mediaType: string; region: string | null; source: string },
    ): string => JSON.stringify([owner, item.mediaType, item.region ?? "", item.source]);
    const occupied = new Map<string, MediaAsset>();
    for (const item of media) {
      const owner = item.gameId ?? item.releaseId;
      if (owner) occupied.set(mediaKey(owner, item), item);
    }

    const targetReleases = new Map<string, string[]>();
    for (const list of releasesByGame.values()) {
      for (const release of list) {
        const owner = destination.get(release.id) ?? release.gameId;
        if (!targetIds.has(owner)) continue;
        const entries = targetReleases.get(owner);
        if (entries) entries.push(release.id);
        else targetReleases.set(owner, [release.id]);
      }
    }

    for (const item of media) {
      if (!item.gameId || !sourceIds.has(item.gameId)) continue;
      const sourceId = item.gameId;
      const targetId = merged.get(sourceId)!;
      const targetKey = mediaKey(targetId, item);
      const conflict = occupied.get(targetKey);
      if (!conflict) {
        await tx.mediaAsset.update({
          where: { id: item.id },
          data: { gameId: targetId },
        });
        occupied.set(targetKey, item);
        continue;
      }

      const placeholder = (value: MediaAsset): boolean =>
        value.status === "missing" && !value.storageKey && !value.sourceUrl;
      if (placeholder(item)) {
        await tx.mediaAsset.delete({ where: { id: item.id } });
        continue;
      }
      if (placeholder(conflict)) {
        await tx.mediaAsset.delete({ where: { id: conflict.id } });
        await tx.mediaAsset.update({
          where: { id: item.id },
          data: { gameId: targetId },
        });
        occupied.set(targetKey, item);
        continue;
      }

      // 同类媒体冲突时，把原媒体挂到该条目的发行下，详情页仍可查看。
      const candidates = [
        ...(releasesByGame.get(sourceId) ?? [])
          .filter((release) => (destination.get(release.id) ?? release.gameId) === targetId)
          .map((release) => release.id),
        ...(targetReleases.get(targetId) ?? []),
      ];
      const releaseId = candidates.find(
        (candidate) => !occupied.has(mediaKey(candidate, item)),
      );
      if (releaseId) {
        await tx.mediaAsset.update({
          where: { id: item.id },
          data: { gameId: null, releaseId },
        });
        occupied.set(mediaKey(releaseId, item), item);
      }
    }

    const sources = await tx.gameSource.findMany({
      where: { gameId: { in: [...sourceIds, ...targetIds] } },
    });
    const occupiedSources = new Set(sources.map((source) => JSON.stringify([source.gameId, source.source])));
    for (const source of sources) {
      const targetId = merged.get(source.gameId);
      if (!targetId) continue;
      const targetKey = JSON.stringify([targetId, source.source]);
      if (occupiedSources.has(targetKey)) continue;
      await tx.gameSource.update({
        where: { id: source.id },
        data: { gameId: targetId },
      });
      occupiedSources.add(targetKey);
    }

    for (const batch of chunks(mapping)) {
      const json = JSON.stringify(batch);
      await tx.$executeRaw`
        UPDATE "ScrapeItem" AS s
        SET "gameId" = v.target
        FROM jsonb_to_recordset(${json}::jsonb) AS v(source text, target text)
        WHERE s."gameId" = v.source AND s.scope = 'game'
      `;
      await tx.$executeRaw`
        UPDATE "ScrapeItem" AS s
        SET "targetId" = v.target
        FROM jsonb_to_recordset(${json}::jsonb) AS v(source text, target text)
        WHERE s.scope = 'game'
          AND s."targetId" = v.source
          AND NOT EXISTS (
            SELECT 1 FROM "ScrapeItem" other
            WHERE other."jobId" = s."jobId"
              AND other.scope = 'game'
              AND other."targetId" = v.target
          )
          AND NOT EXISTS (
            SELECT 1 FROM "ScrapeItem" earlier
            JOIN jsonb_to_recordset(${json}::jsonb) AS m(source text, target text)
              ON earlier."targetId" = m.source
            WHERE earlier."jobId" = s."jobId"
              AND earlier.scope = 'game'
              AND m.target = v.target
              AND earlier.id < s.id
          )
      `;
      for (const table of ["ScrapeJob", "ScrapeSchedule"] as const) {
        await tx.$executeRaw`
          UPDATE ${Prisma.raw(`"${table}"`)} AS j
          SET "targetIds" = ARRAY(
            SELECT mapped.id
            FROM (
              SELECT COALESCE(v.target, t.id) AS id, MIN(t.ordinality) AS position
              FROM unnest(j."targetIds") WITH ORDINALITY AS t(id, ordinality)
              LEFT JOIN jsonb_to_recordset(${json}::jsonb) AS v(source text, target text)
                ON v.source = t.id
              GROUP BY COALESCE(v.target, t.id)
            ) mapped
            ORDER BY mapped.position
          )
          WHERE j.scope = 'game'
            AND EXISTS (
              SELECT 1
              FROM jsonb_to_recordset(${json}::jsonb) AS v(source text, target text)
              WHERE v.source = ANY(j."targetIds")
            )
        `;
      }
    }
  }
}

function isMerged(game: Game): boolean {
  return game.catalogKey?.startsWith("merged:") ?? false;
}

function mergeMetadata(target: Game, source: Game): void {
  const locked = new Set(target.userEditedFields);
  for (const field of ["description", "developer", "publisher"] as const) {
    const sourceLocked = source.userEditedFields.includes(field);
    if (!locked.has(field) && sourceLocked) {
      target[field] = source[field];
    } else if (!locked.has(field) && !target[field] && source[field]) {
      target[field] = source[field];
    }
  }
  if (!locked.has("releaseYear")) {
    if (source.userEditedFields.includes("releaseYear")) {
      target.releaseYear = source.releaseYear;
    } else if (target.releaseYear === null && source.releaseYear !== null) {
      target.releaseYear = source.releaseYear;
    }
  }
  if (!locked.has("title") && source.userEditedFields.includes("title")) {
    target.title = source.title;
  }
  for (const field of source.userEditedFields) {
    if (field !== "sortTitle") locked.add(field);
  }
  target.userEditedFields = [...locked];
  if (!source.catalogOwned) target.catalogOwned = false;
}

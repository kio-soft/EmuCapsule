import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Prisma } from "@prisma/client";
import type {
  MediaType,
  ScrapeAdapter,
  ScrapeCandidate,
  ScrapeDetail,
  ScrapeMedia,
  ScrapeMediaList,
  ScrapeSearchInput,
} from "@emucapsule/shared";
import { SaxesParser } from "saxes";
import * as yauzl from "yauzl";
import type { ScraperConfig } from "../../../config/configuration";
import type { PrismaService } from "../../../prisma/prisma.service";
import {
  normalizeRegion,
  normalizeTitle,
  responseError,
  ScrapeError,
  str,
  yearOf,
  type HttpContext,
} from "./common";
import { fromExternal, toExternal } from "./platforms";

export interface LaunchBoxImage {
  fileName: string;
  type: string;
  region: string | null;
}

export interface LaunchBoxRecord {
  id: string;
  name: string;
  platform: string;
  overview: string | null;
  developer: string | null;
  publisher: string | null;
  releaseYear: number | null;
  genres: string[];
  aliases: Array<{ name: string; region: string | null }>;
  images: LaunchBoxImage[];
}

const MEDIA: Record<string, MediaType> = {
  "Box - Front": "cover",
  "Box - Front - Reconstructed": "cover",
  "Box - 3D": "cover",
  "Box - Back": "box_back",
  "Box - Back - Reconstructed": "box_back",
  "Screenshot - Gameplay": "screenshot",
  "Screenshot - Game Title": "title_screen",
  "Clear Logo": "logo",
  "Fanart - Background": "fanart",
  "Fanart - Box - Front": "fanart",
  "Disc": "disc",
  "Disc - Front": "disc",
  "Cart - Front": "cartridge",
  "Banner": "marquee",
  "Arcade - Marquee": "marquee",
};

export interface LaunchBoxStore {
  get(id: string): Promise<LaunchBoxRecord | null>;
  search(query: string, platform?: string): Promise<LaunchBoxRecord[]>;
  available(): Promise<boolean>;
}

export class PrismaLaunchBoxStore implements LaunchBoxStore {
  constructor(private readonly prisma: PrismaService) {}

  async available(): Promise<boolean> {
    return (await this.prisma.launchBoxIndex.count({ where: { id: "default" } })) > 0;
  }

  async get(id: string): Promise<LaunchBoxRecord | null> {
    const row = await this.prisma.launchBoxGame.findUnique({ where: { id } });
    return row ? (row.data as unknown as LaunchBoxRecord) : null;
  }

  async search(query: string, platform?: string): Promise<LaunchBoxRecord[]> {
    const normalized = normalizeTitle(query);
    if (!normalized) return [];
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = platform
      ? await this.prisma.$queryRaw<Array<{ data: LaunchBoxRecord }>>`
          SELECT "data" FROM "LaunchBoxGame"
          WHERE lower("platform") = lower(${platform})
            AND (
              "name" ILIKE ${pattern}
              OR regexp_replace(lower("name"), '[[:punct:][:space:]]', '', 'g') = ${normalized}
              OR EXISTS (
                SELECT 1 FROM jsonb_array_elements("data"->'aliases') AS a
                WHERE a->>'name' ILIKE ${pattern}
              )
            )
          LIMIT 100`
      : await this.prisma.$queryRaw<Array<{ data: LaunchBoxRecord }>>`
          SELECT "data" FROM "LaunchBoxGame"
          WHERE "name" ILIKE ${pattern}
            OR regexp_replace(lower("name"), '[[:punct:][:space:]]', '', 'g') = ${normalized}
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements("data"->'aliases') AS a
              WHERE a->>'name' ILIKE ${pattern}
            )
          LIMIT 100`;
    const records = rows.map((row) => row.data);
    records.sort((a, b) => {
      const score = (r: LaunchBoxRecord): number =>
        normalizeTitle(r.name) === normalized ||
        r.aliases.some((alias) => normalizeTitle(alias.name) === normalized)
          ? 0
          : 1;
      return score(a) - score(b);
    });
    return records.slice(0, 20);
  }

  async state(): Promise<{
    archiveId: string;
    etag: string | null;
    lastModified: string | null;
    gameCount: number;
    importedAt: Date;
    checkedAt: Date;
  } | null> {
    return this.prisma.launchBoxIndex.findUnique({ where: { id: "default" } });
  }

  async touch(): Promise<void> {
    await this.prisma.launchBoxIndex.update({
      where: { id: "default" },
      data: { checkedAt: new Date() },
    });
  }

  async replace(
    records: LaunchBoxRecord[],
    info: { archiveId: string; etag: string | null; lastModified: string | null },
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.launchBoxGame.deleteMany();
        for (let i = 0; i < records.length; i += 1000) {
          await tx.launchBoxGame.createMany({
            data: records.slice(i, i + 1000).map((record) => ({
              id: record.id,
              platform: record.platform,
              name: record.name,
              data: record as unknown as Prisma.InputJsonValue,
            })),
          });
        }
        const now = new Date();
        await tx.launchBoxIndex.upsert({
          where: { id: "default" },
          create: {
            id: "default",
            ...info,
            gameCount: records.length,
            importedAt: now,
            checkedAt: now,
          },
          update: {
            ...info,
            gameCount: records.length,
            importedAt: now,
            checkedAt: now,
          },
        });
      },
      { maxWait: 15000, timeout: 15 * 60 * 1000 },
    );
  }
}

export async function parseLaunchBoxArchive(file: string): Promise<LaunchBoxRecord[]> {
  const zip = await yauzl.openPromise(file, { lazyEntries: true, autoClose: false });
  try {
    const entry = await new Promise<yauzl.Entry>((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", () => reject(new Error("LaunchBox 压缩包中没有 Metadata.xml")));
      zip.on("entry", (current: yauzl.Entry) => {
        if (current.fileName.toLowerCase() === "metadata.xml") resolve(current);
        else zip.readEntry();
      });
      zip.readEntry();
    });
    const stream = await zip.openReadStreamPromise(entry);
    return await parseLaunchBoxXml(stream);
  } finally {
    zip.close();
  }
}

export async function parseLaunchBoxXml(stream: Readable): Promise<LaunchBoxRecord[]> {
  const games = new Map<string, LaunchBoxRecord>();
  const aliases: Array<{ id: string; name: string; region: string | null }> = [];
  const images: Array<LaunchBoxImage & { id: string }> = [];
  const parser = new SaxesParser({ xmlns: false });
  let depth = 0;
  let recordType: string | null = null;
  let recordDepth = 0;
  let field: string | null = null;
  let fields: Record<string, string> = {};

  parser.on("opentag", (tag) => {
    depth++;
    if (recordType === null) {
      if (
        tag.name === "Game" ||
        tag.name === "GameAlternateName" ||
        tag.name === "GameImage"
      ) {
        recordType = tag.name;
        recordDepth = depth;
        fields = {};
      }
    } else if (depth === recordDepth + 1) {
      field = tag.name;
      fields[field] = "";
    }
  });
  const append = (text: string): void => {
    if (recordType !== null && field !== null) fields[field] += text;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (recordType !== null) {
      if (depth === recordDepth) {
        const id = str(fields.DatabaseID);
        if (id) {
          if (recordType === "Game") {
            const name = str(fields.Name);
            if (name) {
              games.set(id, {
                id,
                name,
                platform: str(fields.Platform) ?? "",
                overview: str(fields.Overview),
                developer: str(fields.Developer),
                publisher: str(fields.Publisher),
                releaseYear: yearOf(fields.ReleaseYear) ?? yearOf(fields.ReleaseDate),
                genres: (fields.Genres ?? "")
                  .split(";")
                  .map((g) => g.trim())
                  .filter(Boolean),
                aliases: [],
                images: [],
              });
            }
          } else if (recordType === "GameAlternateName") {
            const name = str(fields.AlternateName);
            if (name) aliases.push({ id, name, region: str(fields.Region) });
          } else {
            const fileName = str(fields.FileName);
            if (fileName) {
              images.push({
                id,
                fileName,
                type: str(fields.Type) ?? "",
                region: str(fields.Region),
              });
            }
          }
        }
        recordType = null;
        field = null;
      } else if (depth === recordDepth + 1) {
        field = null;
      }
    }
    depth--;
  });

  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    parser.write(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
  }
  parser.close();

  for (const alias of aliases) {
    games.get(alias.id)?.aliases.push({ name: alias.name, region: alias.region });
  }
  for (const image of images) {
    games.get(image.id)?.images.push({
      fileName: image.fileName,
      type: image.type,
      region: image.region,
    });
  }
  return [...games.values()];
}

export class LaunchBoxAdapter implements ScrapeAdapter {
  readonly source = "launchbox" as const;
  private importing: Promise<LaunchBoxImportResult> | undefined;

  constructor(
    private readonly config: ScraperConfig["launchbox"],
    private readonly http: HttpContext,
    private readonly store: LaunchBoxStore &
      Partial<Pick<PrismaLaunchBoxStore, "state" | "touch" | "replace">>,
  ) {}

  async isConfigured(): Promise<boolean> {
    return Boolean(this.config.archiveUrl) && (await this.store.available());
  }

  private async ensure(): Promise<void> {
    if (!(await this.isConfigured())) {
      throw new ScrapeError("LaunchBox 索引尚未导入", this.source, "disabled");
    }
  }

  async prepare(): Promise<void> {
    await this.ensure();
    const state = await this.store.state?.();
    if (
      state &&
      Date.now() - state.checkedAt.getTime() > this.config.refreshHours * 3600 * 1000
    ) {
      await this.importArchive(false);
    }
  }

  importArchive(force = false): Promise<LaunchBoxImportResult> {
    if (!this.importing) {
      this.importing = this.doImport(force).finally(() => {
        this.importing = undefined;
      });
    }
    return this.importing;
  }

  private async doImport(force: boolean): Promise<LaunchBoxImportResult> {
    if (!this.config.archiveUrl) {
      throw new ScrapeError("LaunchBox 尚未配置", this.source, "disabled");
    }
    if (!this.store.replace) {
      throw new ScrapeError("LaunchBox 索引存储不可用", this.source, "permanent");
    }
    const previous = await this.store.state?.();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-launchbox-"));
    const file = path.join(dir, "Metadata.zip");
    try {
      const headers: Record<string, string> = {};
      if (previous && !force) {
        if (previous.etag) headers["If-None-Match"] = previous.etag;
        if (previous.lastModified) headers["If-Modified-Since"] = previous.lastModified;
      }
      const response = await this.http.limiter.run(async () => {
        try {
          return await this.http.fetch(this.config.archiveUrl, {
            headers,
            signal: AbortSignal.timeout(15 * 60 * 1000),
          });
        } catch {
          throw new ScrapeError("LaunchBox 压缩包下载失败", this.source, "transient");
        }
      });
      if (response.status === 304 && previous) {
        await this.store.touch?.();
        return { imported: false, gameCount: previous.gameCount, archiveId: previous.archiveId };
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw responseError(this.http.limiter, response);
      }

      const hash = createHash("sha256");
      const hasher = new Transform({
        transform(chunk: Buffer, _encoding, callback): void {
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
        hasher,
        createWriteStream(file),
      );
      const archiveId = hash.digest("hex");
      if (previous && previous.archiveId === archiveId && !force) {
        await this.store.touch?.();
        return { imported: false, gameCount: previous.gameCount, archiveId };
      }
      const records = await parseLaunchBoxArchive(file);
      if (records.length === 0) {
        throw new ScrapeError("LaunchBox 压缩包中没有游戏资料", this.source, "permanent");
      }
      await this.store.replace(records, {
        archiveId,
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
      });
      return { imported: true, gameCount: records.length, archiveId };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async fetchSearch(input: ScrapeSearchInput): Promise<ScrapeCandidate[]> {
    await this.ensure();
    if (input.checksumOnly || !input.query.trim()) return [];
    const platform = toExternal("launchbox", input.platformCode);
    const records = await this.store.search(input.query, platform);
    return records.map((record) => ({
      source: this.source,
      sourceId: record.id,
      title: record.name,
      platformCode: fromExternal("launchbox", record.platform, input.platformCode),
      year: record.releaseYear,
      region: null,
      matchedBy: "title" as const,
      aliases: record.aliases.map((alias) => alias.name),
    }));
  }

  private async load(sourceId: string): Promise<LaunchBoxRecord> {
    await this.ensure();
    const record = await this.store.get(sourceId);
    if (!record) {
      throw new ScrapeError("LaunchBox 找不到对应资料", this.source, "not-found", 404);
    }
    return record;
  }

  async fetchGameDetail(sourceId: string): Promise<ScrapeDetail> {
    const record = await this.load(sourceId);
    const titles: Record<string, string> = { en: record.name };
    for (const alias of record.aliases) {
      const region = normalizeRegion(alias.region);
      if (region === "cn" && !titles.zh) titles.zh = alias.name;
      if (region === "jp" && !titles.ja) titles.ja = alias.name;
    }
    return {
      source: this.source,
      sourceId,
      titles,
      descriptions: record.overview ? { en: record.overview } : {},
      developer: record.developer,
      publisher: record.publisher,
      releaseYear: record.releaseYear,
      genres: record.genres,
      regions: [],
      variants: [],
      rawPayload: this.http.redactor.json(record),
    };
  }

  async listMedia(sourceId: string): Promise<ScrapeMediaList> {
    const record = await this.load(sourceId);
    const media: ScrapeMedia[] = [];
    const unknown = new Set<string>();
    const images = [...record.images].sort(
      (a, b) => imageRank(a.type) - imageRank(b.type),
    );
    for (const image of images) {
      const mapped = MEDIA[image.type];
      if (!mapped) {
        unknown.add(image.type || "(空)");
        continue;
      }
      let url: string | null = null;
      if (/^https?:\/\//i.test(image.fileName)) {
        url = image.fileName;
      } else if (/^[A-Za-z0-9_-]+\.(png|jpe?g|gif|webp|bmp|mp4|pdf)$/i.test(image.fileName)) {
        url = `https://images.launchbox-app.com/${encodeURIComponent(image.fileName)}`;
      }
      if (!url) continue;
      media.push({
        mediaType: mapped,
        region: normalizeRegion(image.region),
        url,
        originalType: image.type,
      });
    }
    return { media, unknownTypes: [...unknown] };
  }
}

function imageRank(type: string): number {
  if (type === "Box - Front") return 0;
  if (type === "Box - 3D") return 2;
  return 1;
}

export interface LaunchBoxImportResult {
  imported: boolean;
  gameCount: number;
  archiveId: string;
}

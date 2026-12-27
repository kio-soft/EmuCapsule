import type {
  MediaType,
  Region,
  ScrapeAdapter,
  ScrapeCandidate,
  ScrapeDetail,
  ScrapeMedia,
  ScrapeMediaList,
  ScrapeSearchInput,
} from "@emucapsule/shared";
import type { ScraperConfig } from "../../../config/configuration";
import {
  absoluteUrl,
  arr,
  DetailCache,
  normalizeRegion,
  obj,
  put,
  requestJson,
  ScrapeError,
  str,
  yearOf,
  type HttpContext,
  type Obj,
} from "./common";
import { fromExternal, toExternal } from "./platforms";

const MEDIA: Record<string, MediaType> = {
  box_front: "cover",
  box_3d: "cover",
  cover: "cover",
  box_back: "box_back",
  screenshot: "screenshot",
  screenshots: "screenshot",
  title: "title_screen",
  title_screen: "title_screen",
  wheel: "logo",
  clearlogo: "logo",
  logo: "logo",
  fanart: "fanart",
  disc: "disc",
  cartridge: "cartridge",
  manual: "manual",
  video: "video",
  video_lq: "video",
  video_hq: "video",
  bezel: "bezel",
  marquee: "marquee",
};

export class RegVaultAdapter implements ScrapeAdapter {
  readonly source = "regvault" as const;
  private readonly cache = new DetailCache<Obj>();

  constructor(
    private readonly config: ScraperConfig["regvault"],
    private readonly http: HttpContext,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.baseUrl);
  }

  private async get(path: string, params?: Record<string, string>): Promise<unknown> {
    if (!this.isConfigured()) {
      throw new ScrapeError("REG-Vault 尚未配置", this.source, "disabled");
    }
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
    return requestJson(this.http, url, { headers });
  }

  private candidate(
    value: unknown,
    matchedBy: "checksum" | "title",
    preferred?: string,
  ): ScrapeCandidate | null {
    const game = obj(value);
    const system = str(game.system);
    const hash = str(game.rom_hash);
    const title = str(game.title_zh) ?? str(game.title_en) ?? str(game.title) ?? str(game.title_fr);
    if (!system || !hash || !title) return null;
    return {
      source: this.source,
      sourceId: `${system}/${hash}`,
      title,
      platformCode: fromExternal("regvault", system, preferred),
      year: yearOf(game.year),
      region: normalizeRegion(game.region),
      matchedBy,
      aliases: localized(game, "title_"),
    };
  }

  async fetchSearch(input: ScrapeSearchInput): Promise<ScrapeCandidate[]> {
    const system = toExternal("regvault", input.platformCode);
    const c = input.checksums;
    if (system && c) {
      const hash = c.md5 || c.sha1 || c.crc32;
      if (hash) {
        try {
          const data = unwrap(
            await this.get(
              `/api/v1/game/${encodeURIComponent(system)}/${encodeURIComponent(hash.toLowerCase())}`,
            ),
          );
          const candidate = this.candidate(data, "checksum", input.platformCode);
          if (candidate) {
            this.cache.set(candidate.sourceId, data);
            return [candidate];
          }
        } catch (error) {
          if (!(error instanceof ScrapeError && error.kind === "not-found")) throw error;
        }
      }
    }
    if (input.checksumOnly || !input.query.trim()) return [];
    const params: Record<string, string> = { q: input.query, limit: "20" };
    if (system) params.system = system;
    const data = obj(await this.get("/api/v1/browse", params));
    return arr(data.games)
      .map((game) => this.candidate(game, "title", input.platformCode))
      .filter((candidate): candidate is ScrapeCandidate => candidate !== null);
  }

  private split(sourceId: string): [string, string] {
    const index = sourceId.indexOf("/");
    if (index <= 0 || index === sourceId.length - 1) {
      throw new ScrapeError("REG-Vault 来源编号无效", this.source, "permanent");
    }
    return [sourceId.slice(0, index), sourceId.slice(index + 1)];
  }

  private async load(sourceId: string): Promise<Obj> {
    const cached = this.cache.get(sourceId);
    if (cached) return cached;
    const [system, hash] = this.split(sourceId);
    const data = unwrap(
      await this.get(
        `/api/v1/game/${encodeURIComponent(system)}/${encodeURIComponent(hash)}`,
      ),
    );
    if (!str(data.rom_hash)) {
      throw new ScrapeError("REG-Vault 找不到对应资料", this.source, "not-found", 404);
    }
    this.cache.set(sourceId, data);
    return data;
  }

  async fetchGameDetail(sourceId: string): Promise<ScrapeDetail> {
    const game = await this.load(sourceId);
    const [system, hash] = this.split(sourceId);
    let variants: unknown[] = [];
    try {
      const data = await this.get(
        `/api/v1/variants/${encodeURIComponent(system)}/${encodeURIComponent(hash)}`,
      );
      variants = Array.isArray(data) ? data : arr(obj(data).variants);
    } catch (error) {
      if (!(error instanceof ScrapeError && error.kind === "not-found")) throw error;
    }

    const titles: Record<string, string> = {};
    const descriptions: Record<string, string> = {};
    for (const [key, value] of Object.entries(game)) {
      if (key.startsWith("title_")) put(titles, key.slice(6), value);
      if (key.startsWith("description_")) put(descriptions, key.slice(12), value);
    }
    if (!titles.default) put(titles, "default", game.title);
    if (!descriptions.default) put(descriptions, "default", game.description);

    const mapped = variants.map(obj).map((variant) => ({
      sourceId: `${str(variant.system) ?? system}/${str(variant.rom_hash) ?? hash}`,
      title:
        str(variant.title_zh) ??
        str(variant.title_en) ??
        str(variant.title) ??
        str(variant.name) ??
        sourceId,
      region: normalizeRegion(variant.region),
      language: str(variant.language),
      revision: str(variant.revision),
    }));
    const regions = new Set<Region>();
    const own = normalizeRegion(game.region);
    if (own) regions.add(own);
    for (const variant of mapped) if (variant.region) regions.add(variant.region);

    return {
      source: this.source,
      sourceId,
      titles,
      descriptions,
      developer: str(game.developer),
      publisher: str(game.publisher),
      releaseYear: yearOf(game.year),
      genres: Array.isArray(game.genre)
        ? game.genre.map(str).filter((g): g is string => g !== null)
        : str(game.genre)
          ? [str(game.genre)!]
          : [],
      regions: [...regions],
      variants: mapped,
      rawPayload: this.http.redactor.json({ game, variants }),
    };
  }

  async listMedia(sourceId: string): Promise<ScrapeMediaList> {
    const game = await this.load(sourceId);
    const media: ScrapeMedia[] = [];
    const unknown = new Set<string>();
    const base = this.config.baseUrl.replace(/\/+$/, "") + "/";

    const visit = (type: string, value: unknown, inheritedRegion: Region | null): void => {
      if (value === null || value === undefined || value === "") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(type, item, inheritedRegion);
        return;
      }
      const mapped = MEDIA[type];
      if (!mapped) {
        unknown.add(type);
        return;
      }
      const record = obj(value);
      const raw =
        typeof value === "string"
          ? value
          : str(record.url) ?? str(record.src) ?? str(record.path);
      const url = absoluteUrl(raw, base);
      if (!url) return;
      media.push({
        mediaType: mapped,
        region: record.region !== undefined ? normalizeRegion(record.region) : inheritedRegion,
        url: this.http.redactor.url(url),
        originalType: type,
      });
    };

    const region = normalizeRegion(game.region);
    for (const [type, value] of Object.entries(obj(game.assets))) {
      visit(type, value, region);
    }
    return { media, unknownTypes: [...unknown] };
  }
}

function unwrap(value: unknown): Obj {
  const data = obj(value);
  return data.game && typeof data.game === "object" ? obj(data.game) : data;
}

function localized(game: Obj, prefix: string): string[] {
  return [
    ...new Set(
      Object.entries(game)
        .filter(([key]) => key.startsWith(prefix))
        .map(([, value]) => str(value))
        .filter((value): value is string => value !== null),
    ),
  ];
}

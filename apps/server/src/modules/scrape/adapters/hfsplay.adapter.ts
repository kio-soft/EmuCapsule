import type {
  MediaType,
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
  textOf,
  yearOf,
  type HttpContext,
  type Obj,
} from "./common";
import { fromExternal, samePlatform, toExternal } from "./platforms";

export class HfsPlayAdapter implements ScrapeAdapter {
  readonly source = "hfsplay" as const;
  private token: { value: string; expires: number } | undefined;
  private tokenPromise: Promise<string> | undefined;
  private readonly cache = new DetailCache<Obj>();

  constructor(
    private readonly config: ScraperConfig["hfsplay"],
    private readonly http: HttpContext,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.baseUrl && this.config.user && this.config.password);
  }

  private base(): string {
    return this.config.baseUrl.replace(/\/+$/, "");
  }

  private async authenticate(): Promise<string> {
    if (!this.isConfigured()) {
      throw new ScrapeError("HFS-DB 尚未配置", this.source, "disabled");
    }
    if (this.token && this.token.expires > Date.now()) return this.token.value;
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        const { user, password } = this.config;
        const data = obj(
          await requestJson(this.http, `${this.base()}/auth/token`, {
            method: "POST",
            headers: {
              Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ username: user, password }).toString(),
          }),
        );
        const token = str(data.token);
        if (!token) {
          throw new ScrapeError("HFS-DB 无法取得访问令牌", this.source, "permanent");
        }
        this.http.redactor.add(token);
        this.token = { value: token, expires: Date.now() + 30 * 60 * 1000 };
        return token;
      })().finally(() => {
        this.tokenPromise = undefined;
      });
    }
    return this.tokenPromise;
  }

  async mediaHeaders(value: string): Promise<Record<string, string>> {
    if (!this.isConfigured()) return {};
    try {
      if (new URL(value).origin === new URL(this.base()).origin) {
        return { Authorization: `Token ${await this.authenticate()}` };
      }
    } catch (error) {
      if (error instanceof ScrapeError) throw error;
    }
    return {};
  }

  private async get(path: string, params: Record<string, string> = {}): Promise<unknown> {
    const token = await this.authenticate();
    const url = new URL(`${this.base()}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    try {
      return await requestJson(this.http, url, {
        headers: { Authorization: `Token ${token}`, Accept: "application/json" },
      });
    } catch (error) {
      if (error instanceof ScrapeError && error.status === 401) this.token = undefined;
      throw error;
    }
  }

  private platform(game: Obj, preferred?: string): string | null {
    const system = game.system;
    const id = str(obj(system).id) ?? str(system) ?? str(game.system_id);
    return fromExternal("hfsplay", id, preferred);
  }

  private candidate(
    game: Obj,
    matchedBy: "checksum" | "title",
    preferred?: string,
  ): ScrapeCandidate | null {
    const id = str(game.id);
    const title = str(game.name_zh) ?? str(game.name_en) ?? str(game.name_fr) ?? str(game.name);
    if (!id || !title) return null;
    return {
      source: this.source,
      sourceId: id,
      title,
      platformCode: this.platform(game, preferred),
      year: releaseYear(game),
      region: normalizeRegion(game.region),
      matchedBy,
      aliases: Object.entries(game)
        .filter(([key]) => key.startsWith("name_"))
        .map(([, value]) => str(value))
        .filter((value): value is string => value !== null),
    };
  }

  private results(data: unknown): Obj[] {
    return Array.isArray(data) ? data.map(obj) : arr(obj(data).results).map(obj);
  }

  async fetchSearch(input: ScrapeSearchInput): Promise<ScrapeCandidate[]> {
    if (!this.isConfigured()) {
      throw new ScrapeError("HFS-DB 尚未配置", this.source, "disabled");
    }
    const system = toExternal("hfsplay", input.platformCode);
    const collect = (games: Obj[], matchedBy: "checksum" | "title"): ScrapeCandidate[] => {
      const result: ScrapeCandidate[] = [];
      for (const game of games) {
        const candidate = this.candidate(game, matchedBy, input.platformCode);
        if (!candidate) continue;
        if (!samePlatform(candidate.platformCode, input.platformCode)) continue;
        this.cache.set(candidate.sourceId, game);
        result.push(candidate);
      }
      return result;
    };

    if (input.checksums?.md5) {
      const data = await this.get("/games", {
        medias__md5: input.checksums.md5.toLowerCase(),
      });
      const found = collect(this.results(data), "checksum");
      if (found.length > 0) return found;
    }
    if (input.checksumOnly || !input.query.trim()) return [];
    const params: Record<string, string> = { search: input.query, limit: "25" };
    if (system) params.system = system;
    return collect(this.results(await this.get("/games", params)), "title");
  }

  private async load(sourceId: string): Promise<Obj> {
    const cached = this.cache.get(sourceId);
    if (cached) return cached;
    const data = obj(await this.get(`/games/${encodeURIComponent(sourceId)}`));
    const game = data.id !== undefined ? data : this.results(data)[0] ?? {};
    if (!str(game.id)) {
      throw new ScrapeError("HFS-DB 找不到对应资料", this.source, "not-found", 404);
    }
    this.cache.set(sourceId, game);
    return game;
  }

  async fetchGameDetail(sourceId: string): Promise<ScrapeDetail> {
    const game = await this.load(sourceId);
    const titles: Record<string, string> = {};
    const descriptions: Record<string, string> = {};
    for (const [key, value] of Object.entries(game)) {
      if (key.startsWith("name_")) put(titles, key.slice(5), value);
      if (key.startsWith("description_")) put(descriptions, key.slice(12), value);
    }
    put(titles, "default", game.name);
    put(descriptions, "default", game.description);

    const metadata = new Map<string, string[]>();
    for (const entry of arr(game.metadata).map(obj)) {
      const name = str(entry.name);
      const value = textOf(entry.value);
      if (name && value) metadata.set(name, [...(metadata.get(name) ?? []), value]);
    }
    const region = normalizeRegion(game.region);
    return {
      source: this.source,
      sourceId,
      titles,
      descriptions,
      developer: metadata.get("developer")?.[0] ?? null,
      publisher: metadata.get("editor")?.[0] ?? metadata.get("manufacturer")?.[0] ?? null,
      releaseYear: releaseYear(game),
      genres: metadata.get("genre") ?? [],
      regions: region ? [region] : [],
      variants: [],
      rawPayload: this.http.redactor.json(game),
    };
  }

  async listMedia(sourceId: string): Promise<ScrapeMediaList> {
    const game = await this.load(sourceId);
    const media: ScrapeMedia[] = [];
    const unknown = new Set<string>();
    for (const entry of arr(game.medias).map(obj)) {
      const type = str(entry.type) ?? "";
      const metadata = arr(entry.metadata).map(obj);
      const subtype =
        str(metadata.find((m) => m.name === `${type}type`)?.value) ??
        str(entry.description) ??
        "";
      const regionMeta = metadata.find((m) => m.name === "region");
      const mapped = mapMedia(type.toLowerCase(), subtype.toLowerCase());
      if (!mapped) {
        unknown.add(subtype ? `${type}/${subtype}` : type);
        continue;
      }
      const url = absoluteUrl(entry.file, `${this.base()}/`);
      if (!url) continue;
      media.push({
        mediaType: mapped,
        region: normalizeRegion(entry.region ?? regionMeta?.value),
        url: this.http.redactor.url(url),
        originalType: subtype ? `${type}/${subtype}` : type,
      });
    }
    // 2D 封面优先。
    media.sort((a, b) => {
      const rank = (m: ScrapeMedia): number => (m.originalType.startsWith("cover3d") ? 1 : 0);
      return rank(a) - rank(b);
    });
    return { media, unknownTypes: [...unknown] };
  }
}

function mapMedia(type: string, subtype: string): MediaType | null {
  switch (type) {
    case "cover2d":
      if (subtype === "back") return "box_back";
      if (subtype === "" || subtype === "front") return "cover";
      return null;
    case "cover3d":
      return "cover";
    case "screenshot":
      return subtype === "title" ? "title_screen" : "screenshot";
    case "logo":
      return "logo";
    case "wheel":
    case "marquee":
      return "marquee";
    case "wallpaper":
      return "fanart";
    case "artwork":
      if (subtype === "marquee") return "marquee";
      return "fanart";
    case "cartridge":
      return "cartridge";
    case "disc":
    case "cd":
      return "disc";
    case "manual":
      return "manual";
    case "video":
      return "video";
    case "bezel":
      return "bezel";
    default:
      return null;
  }
}

function releaseYear(game: Obj): number | null {
  for (const key of ["released_at_WORLD", "released_at_US", "released_at_PAL", "released_at_JPN"]) {
    const year = yearOf(game[key]);
    if (year !== null) return year;
  }
  return yearOf(game.released_at);
}

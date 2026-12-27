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
  obj,
  put,
  requestJson,
  ScrapeError,
  str,
  type HttpContext,
  type Obj,
} from "./common";
import { fromExternal, toExternal } from "./platforms";

const FIELDS = [
  "id",
  "name",
  "summary",
  "first_release_date",
  "platforms",
  "involved_companies.company.name",
  "involved_companies.developer",
  "involved_companies.publisher",
  "genres.name",
  "alternative_names.name",
  "game_localizations.name",
  "cover.image_id",
  "cover.url",
  "screenshots.image_id",
  "screenshots.url",
  "artworks.image_id",
  "artworks.url",
].join(",");

export class IgdbAdapter implements ScrapeAdapter {
  readonly source = "igdb" as const;
  private token: { value: string; expires: number } | undefined;
  private tokenPromise: Promise<string> | undefined;
  private readonly cache = new DetailCache<Obj>();

  constructor(
    private readonly config: ScraperConfig["igdb"],
    private readonly http: HttpContext,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }

  async authenticate(): Promise<string> {
    if (!this.isConfigured()) {
      throw new ScrapeError("IGDB 尚未配置", this.source, "disabled");
    }
    if (this.token && this.token.expires > Date.now()) return this.token.value;
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        const body = new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          grant_type: "client_credentials",
        });
        const data = obj(
          await requestJson(this.http, "https://id.twitch.tv/oauth2/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
          }),
        );
        const token = str(data.access_token);
        if (!token) {
          throw new ScrapeError("IGDB 无法取得访问令牌", this.source, "permanent");
        }
        this.http.redactor.add(token);
        const expires = Number(data.expires_in);
        this.token = {
          value: token,
          expires: Date.now() + Math.max(0, (Number.isFinite(expires) ? expires : 3600) - 60) * 1000,
        };
        return token;
      })().finally(() => {
        this.tokenPromise = undefined;
      });
    }
    return this.tokenPromise;
  }

  private async query(endpoint: string, body: string): Promise<Obj[]> {
    const token = await this.authenticate();
    try {
      const data = await requestJson(this.http, `https://api.igdb.com/v4/${endpoint}`, {
        method: "POST",
        headers: {
          "Client-ID": this.config.clientId,
          Authorization: `Bearer ${token}`,
          "Content-Type": "text/plain",
          Accept: "application/json",
        },
        body,
      });
      return arr(data).map(obj);
    } catch (error) {
      if (error instanceof ScrapeError && error.status === 401) {
        this.token = undefined;
      }
      throw error;
    }
  }

  async fetchSearch(input: ScrapeSearchInput): Promise<ScrapeCandidate[]> {
    if (!this.isConfigured()) {
      throw new ScrapeError("IGDB 尚未配置", this.source, "disabled");
    }
    if (input.checksumOnly || !input.query.trim()) return [];
    const platform = toExternal("igdb", input.platformCode);
    if (platform !== undefined && !/^\d+$/.test(platform)) return [];
    const escaped = input.query.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const where = platform ? ` where platforms = (${platform});` : "";
    const games = await this.query(
      "games",
      `search "${escaped}"; fields id,name,first_release_date,platforms,alternative_names.name;${where} limit 20;`,
    );
    const result: ScrapeCandidate[] = [];
    for (const game of games) {
      const id = str(game.id);
      const title = str(game.name);
      if (!id || !title) continue;
      const platforms = arr(game.platforms).map(str);
      const selected =
        platform && platforms.includes(platform)
          ? platform
          : platforms.find((p) => p !== null) ?? null;
      result.push({
        source: this.source,
        sourceId: id,
        title,
        platformCode: fromExternal("igdb", selected, input.platformCode),
        year: unixYear(game.first_release_date),
        region: null,
        matchedBy: "title",
        aliases: arr(game.alternative_names)
          .map((a) => str(obj(a).name))
          .filter((a): a is string => a !== null),
      });
    }
    return result;
  }

  private async load(sourceId: string): Promise<Obj> {
    if (!/^\d+$/.test(sourceId)) {
      throw new ScrapeError("IGDB 来源编号无效", this.source, "permanent");
    }
    const cached = this.cache.get(sourceId);
    if (cached) return cached;
    const games = await this.query(
      "games",
      `fields ${FIELDS}; where id = ${sourceId}; limit 1;`,
    );
    const game = games[0];
    if (!game) {
      throw new ScrapeError("IGDB 找不到对应资料", this.source, "not-found", 404);
    }
    this.cache.set(sourceId, game);
    return game;
  }

  async fetchGameDetail(sourceId: string): Promise<ScrapeDetail> {
    const game = await this.load(sourceId);
    const titles: Record<string, string> = {};
    const descriptions: Record<string, string> = {};
    put(titles, "en", game.name);
    put(descriptions, "en", game.summary);
    const companies = arr(game.involved_companies).map(obj);
    const company = (flag: "developer" | "publisher"): string | null => {
      const names = companies
        .filter((c) => c[flag] === true)
        .map((c) => str(obj(c.company).name))
        .filter((n): n is string => n !== null);
      return names.length > 0 ? names.join(", ") : null;
    };
    return {
      source: this.source,
      sourceId,
      titles,
      descriptions,
      developer: company("developer"),
      publisher: company("publisher"),
      releaseYear: unixYear(game.first_release_date),
      genres: arr(game.genres)
        .map((g) => str(obj(g).name))
        .filter((g): g is string => g !== null),
      regions: [],
      variants: [],
      rawPayload: this.http.redactor.json(game),
    };
  }

  async listMedia(sourceId: string): Promise<ScrapeMediaList> {
    const game = await this.load(sourceId);
    const media: ScrapeMedia[] = [];
    const add = (value: unknown, mediaType: MediaType, originalType: string): void => {
      const image = obj(value);
      const imageId = str(image.image_id);
      const url = imageId
        ? `https://images.igdb.com/igdb/image/upload/t_1080p/${encodeURIComponent(imageId)}.jpg`
        : absoluteUrl(image.url);
      if (url) media.push({ mediaType, region: null, url, originalType });
    };
    add(game.cover, "cover", "cover");
    for (const item of arr(game.screenshots)) add(item, "screenshot", "screenshots");
    for (const item of arr(game.artworks)) add(item, "fanart", "artworks");
    return { media, unknownTypes: [] };
  }
}

function unixYear(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const year = new Date(value * 1000).getUTCFullYear();
  return Number.isFinite(year) && year >= 0 && year <= 9999 ? year : null;
}

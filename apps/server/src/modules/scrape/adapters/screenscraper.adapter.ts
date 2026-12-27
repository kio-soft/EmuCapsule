import type {
  MediaType,
  Region,
  ScrapeAdapter,
  ScrapeCandidate,
  ScrapeDetail,
  ScrapeMedia,
  ScrapeMediaList,
  ScrapeSearchInput,
  ScrapeVariant,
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
import { fromExternal, toExternal } from "./platforms";

const MEDIA: Record<string, MediaType> = {
  "box-2D": "cover",
  "box-3D": "cover",
  "box-2D-back": "box_back",
  ss: "screenshot",
  sstitle: "title_screen",
  wheel: "logo",
  "wheel-hd": "logo",
  fanart: "fanart",
  "support-2D": "cartridge",
  "support-texture": "cartridge",
  manuel: "manual",
  video: "video",
  "video-normalized": "video",
  "bezel-4-3": "bezel",
  "bezel-16-9": "bezel",
  "bezel-4-3-v": "bezel",
  "bezel-16-9-v": "bezel",
  marquee: "marquee",
  screenmarquee: "marquee",
};

const DISC_PLATFORMS = new Set(["ps1", "ps2", "dreamcast", "saturn"]);

export class ScreenScraperAdapter implements ScrapeAdapter {
  readonly source = "screenscraper" as const;
  private readonly cache = new DetailCache<Obj>();
  private userInfoAt = 0;
  private userInfoPromise: Promise<void> | undefined;

  constructor(
    private readonly config: ScraperConfig["screenscraper"],
    private readonly http: HttpContext,
  ) {}

  isConfigured(): boolean {
    const c = this.config;
    return Boolean(c.devId && c.devPassword && c.user && c.password);
  }

  private url(endpoint: string, params: Record<string, string | undefined> = {}): URL {
    const url = new URL(`https://api.screenscraper.fr/api2/${endpoint}`);
    const c = this.config;
    const all: Record<string, string | undefined> = {
      devid: c.devId,
      devpassword: c.devPassword,
      softname: this.config.softname || "emucapsule",
      output: "json",
      ssid: c.user,
      sspassword: c.password,
      ...params,
    };
    for (const [key, value] of Object.entries(all)) {
      if (value !== undefined && value !== "") url.searchParams.set(key, value);
    }
    return url;
  }

  /** 下载媒体时重新附上凭据，数据库中只保存去掉凭据的地址。 */
  authorizeMedia(value: string): string {
    try {
      const url = new URL(value);
      if (
        url.protocol === "https:" &&
        (url.hostname === "api.screenscraper.fr" ||
          url.hostname === "www.screenscraper.fr" ||
          url.hostname === "screenscraper.fr") &&
        this.isConfigured()
      ) {
        url.searchParams.set("devid", this.config.devId);
        url.searchParams.set("devpassword", this.config.devPassword);
        url.searchParams.set("softname", this.config.softname || "emucapsule");
        url.searchParams.set("ssid", this.config.user);
        url.searchParams.set("sspassword", this.config.password);
        return url.toString();
      }
    } catch {
      return value;
    }
    return value;
  }

  private ensure(): void {
    if (!this.isConfigured()) {
      throw new ScrapeError("ScreenScraper 尚未配置", this.source, "disabled");
    }
  }

  private async ensureUser(): Promise<void> {
    this.ensure();
    if (Date.now() - this.userInfoAt < 30 * 60 * 1000) return;
    if (!this.userInfoPromise) {
      this.userInfoPromise = (async () => {
        const data = obj(await requestJson(this.http, this.url("ssuserInfos.php")));
        const user = obj(obj(data.response).ssuser);
        const threads = Number(user.maxthreads);
        const perMinute = Number(user.maxrequestspermin);
        const perDay = Number(user.maxrequestsperday);
        const used = Number(user.requeststoday);
        const failed = Number(user.requestskotoday);
        const maxFailed = Number(user.maxrequestskoperday);
        this.http.limiter.configure({
          concurrency: Number.isFinite(threads) && threads >= 1 ? Math.floor(threads) : 1,
          intervalMs:
            Number.isFinite(perMinute) && perMinute > 0
              ? Math.ceil(60000 / perMinute)
              : 1000,
          ...(Number.isFinite(perDay) && perDay > 0 ? { dailyLimit: perDay } : {}),
        });
        this.userInfoAt = Date.now();
        if (
          (Number.isFinite(perDay) && perDay > 0 && used >= perDay) ||
          (Number.isFinite(maxFailed) && maxFailed > 0 && failed >= maxFailed)
        ) {
          throw this.http.limiter.quotaExceeded();
        }
      })().finally(() => {
        this.userInfoPromise = undefined;
      });
    }
    await this.userInfoPromise;
  }

  private async get(endpoint: string, params: Record<string, string | undefined>): Promise<Obj> {
    await this.ensureUser();
    return obj(obj(await requestJson(this.http, this.url(endpoint, params))).response);
  }

  private remember(game: Obj): void {
    const id = str(game.id);
    if (id) this.cache.set(id, game);
  }

  private candidate(
    game: Obj,
    platformCode: string | undefined,
    matchedBy: "checksum" | "title",
  ): ScrapeCandidate | null {
    const id = str(game.id);
    if (!id) return null;
    const names = arr(game.noms).map(obj);
    const preferred =
      names.find((n) => n.region === "cn") ??
      names.find((n) => n.region === "wor") ??
      names.find((n) => n.region === "us") ??
      names.find((n) => n.region === "ss") ??
      names[0];
    const title = str(preferred?.text) ?? str(game.nom) ?? str(game.name);
    if (!title) return null;
    const dates = arr(game.dates).map(obj);
    const regions = arr(game.regionshortnames)
      .map((r) => normalizeRegion(textOf(r)))
      .filter((r): r is Region => r !== null);
    return {
      source: this.source,
      sourceId: id,
      title,
      platformCode: fromExternal("screenscraper", str(obj(game.systeme).id), platformCode),
      year: earliestYear(dates.map((d) => yearOf(d.text))),
      region: regions[0] ?? null,
      matchedBy,
      aliases: names.map((n) => str(n.text)).filter((n): n is string => n !== null),
    };
  }

  async fetchSearch(input: ScrapeSearchInput): Promise<ScrapeCandidate[]> {
    this.ensure();
    const systemeid = toExternal("screenscraper", input.platformCode);
    const c = input.checksums;
    if (c && (c.sha1 || c.md5 || c.crc32)) {
      try {
        const response = await this.get("jeuInfos.php", {
          systemeid,
          romtype: /\.(iso|chd|cue|bin|img|pbp|cso)$/i.test(c.fileName ?? "") ? "iso" : "rom",
          romnom: c.fileName,
          romtaille: c.size !== undefined ? String(c.size) : undefined,
          sha1: c.sha1 ?? undefined,
          md5: c.md5 ?? undefined,
          crc: c.crc32 ?? undefined,
        });
        const game = obj(response.jeu);
        this.remember(game);
        const candidate = this.candidate(game, input.platformCode, "checksum");
        if (candidate) return [candidate];
      } catch (error) {
        if (!(error instanceof ScrapeError && error.kind === "not-found")) throw error;
      }
    }
    if (input.checksumOnly || !input.query.trim()) return [];
    try {
      const response = await this.get("jeuRecherche.php", {
        systemeid,
        recherche: input.query,
      });
      const games = arr(response.jeux).map(obj);
      const result: ScrapeCandidate[] = [];
      for (const game of games) {
        const candidate = this.candidate(game, input.platformCode, "title");
        if (candidate) result.push(candidate);
      }
      return result.slice(0, 30);
    } catch (error) {
      if (error instanceof ScrapeError && error.kind === "not-found") return [];
      throw error;
    }
  }

  private async load(sourceId: string, platformCode?: string): Promise<Obj> {
    this.ensure();
    const cached = this.cache.get(sourceId);
    if (cached) return cached;
    const response = await this.get("jeuInfos.php", {
      gameid: sourceId,
      systemeid: toExternal("screenscraper", platformCode),
    });
    const game = obj(response.jeu);
    if (!str(game.id)) {
      throw new ScrapeError("ScreenScraper 找不到对应资料", this.source, "not-found", 404);
    }
    this.remember(game);
    return game;
  }

  async fetchGameDetail(sourceId: string, platformCode?: string): Promise<ScrapeDetail> {
    const game = await this.load(sourceId, platformCode);
    const titles: Record<string, string> = {};
    const descriptions: Record<string, string> = {};
    for (const name of arr(game.noms).map(obj)) {
      const region = str(name.region);
      if (!region) continue;
      // ScreenScraper 的标题按地区给出，这里转换成语言键。
      const language =
        region === "cn" ? "zh" :
        region === "jp" ? "ja" :
        region === "us" || region === "wor" || region === "uk" ? "en" :
        region === "kr" ? "ko" :
        region;
      if (!titles[language]) put(titles, language, name.text);
    }
    if (!titles.default) put(titles, "default", game.nom ?? game.name);
    for (const synopsis of arr(game.synopsis).map(obj)) {
      const language = str(synopsis.langue) ?? "default";
      put(descriptions, language, synopsis.text);
    }
    const genres = arr(game.genres)
      .map(obj)
      .map((genre) => {
        const names = arr(genre.noms).map(obj);
        return (
          str(names.find((n) => n.langue === "zh")?.text) ??
          str(names.find((n) => n.langue === "en")?.text) ??
          str(names[0]?.text) ??
          textOf(genre.nom)
        );
      })
      .filter((g): g is string => Boolean(g));

    const regions = new Set<Region>();
    const variants: ScrapeVariant[] = [];
    for (const date of arr(game.dates).map(obj)) {
      const region = normalizeRegion(date.region);
      if (region) regions.add(region);
    }
    for (const rom of arr(game.roms).map(obj)) {
      const region = normalizeRegion(rom.regions ? arr(rom.regions)[0] ?? rom.regions : rom.region);
      if (region) regions.add(region);
      const romId = str(rom.romid) ?? str(rom.id);
      if (romId) {
        variants.push({
          sourceId: romId,
          title: str(rom.romfilename) ?? str(rom.filename) ?? str(game.nom) ?? sourceId,
          region,
          language: str(arr(rom.languages)[0]) ?? str(rom.language),
          revision: str(rom.version),
        });
      }
    }

    return {
      source: this.source,
      sourceId,
      titles,
      descriptions,
      developer: textOf(game.developpeur),
      publisher: textOf(game.editeur),
      releaseYear: earliestYear(arr(game.dates).map((d) => yearOf(obj(d).text))),
      genres,
      regions: [...regions],
      variants,
      rawPayload: this.http.redactor.json(game),
    };
  }

  async listMedia(sourceId: string, platformCode?: string): Promise<ScrapeMediaList> {
    const game = await this.load(sourceId, platformCode);
    const media: ScrapeMedia[] = [];
    const unknown = new Set<string>();
    const platform = fromExternal("screenscraper", str(obj(game.systeme).id), platformCode);
    const entries = arr(game.medias).map(obj);
    // 2D 盒图优先于 3D 盒图。
    entries.sort((a, b) => rank(a) - rank(b));
    for (const entry of entries) {
      const type = str(entry.type) ?? "";
      let mapped = MEDIA[type];
      if (!mapped) {
        if (type) unknown.add(type);
        continue;
      }
      if (mapped === "cartridge" && platform && DISC_PLATFORMS.has(platform)) {
        mapped = "disc";
      }
      const url = absoluteUrl(entry.url);
      if (!url) continue;
      let romChecksum: string | null = null;
      if (str(entry.parent) === "rom") {
        romChecksum =
          str(entry.romsha1) ??
          str(entry.sha1) ??
          str(entry.rommd5) ??
          str(entry.romcrc) ??
          findRomChecksum(game, str(entry.romid) ?? str(game.romid));
      }
      media.push({
        mediaType: mapped,
        region: normalizeRegion(entry.region),
        url: this.http.redactor.url(url),
        originalType: type,
        romChecksum,
      });
    }
    return { media, unknownTypes: [...unknown] };
  }
}

function findRomChecksum(game: Obj, romId: string | null): string | null {
  if (!romId) return null;
  for (const rom of arr(game.roms).map(obj)) {
    if ((str(rom.romid) ?? str(rom.id)) === romId) {
      return str(rom.romsha1) ?? str(rom.rommd5) ?? str(rom.romcrc);
    }
  }
  return null;
}

function rank(entry: Obj): number {
  return entry.type === "box-3D" ? 1 : 0;
}

function earliestYear(years: Array<number | null>): number | null {
  const valid = years.filter((y): y is number => y !== null);
  return valid.length > 0 ? Math.min(...valid) : null;
}

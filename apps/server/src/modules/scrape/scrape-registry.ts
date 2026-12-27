import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  SCRAPE_SOURCES,
  type ScrapeAdapter,
  type ScrapeSourceId,
} from "@emucapsule/shared";
import { ApiError } from "../../common/errors";
import { RedisService } from "../../common/redis.service";
import type { ScraperConfig } from "../../config/configuration";
import { PrismaService } from "../../prisma/prisma.service";
import {
  RateLimiter,
  Redactor,
  ScrapeError,
  type FetchLike,
  type HttpContext,
  type RatePolicy,
} from "./adapters/common";
import { HfsPlayAdapter } from "./adapters/hfsplay.adapter";
import { IgdbAdapter } from "./adapters/igdb.adapter";
import {
  LaunchBoxAdapter,
  PrismaLaunchBoxStore,
} from "./adapters/launchbox.adapter";
import { RegVaultAdapter } from "./adapters/regvault.adapter";
import { ScreenScraperAdapter } from "./adapters/screenscraper.adapter";

export const SOURCE_LABELS: Record<ScrapeSourceId, string> = {
  screenscraper: "ScreenScraper",
  launchbox: "LaunchBox",
  regvault: "REG-Vault",
  hfsplay: "HFS-DB",
  igdb: "IGDB",
};

@Injectable()
export class ScrapeRegistry {
  private readonly logger = new Logger(ScrapeRegistry.name);
  readonly config: ScraperConfig;
  readonly redactor: Redactor;
  readonly limiters = new Map<ScrapeSourceId, RateLimiter>();
  readonly adapters = new Map<ScrapeSourceId, ScrapeAdapter>();
  readonly screenscraper: ScreenScraperAdapter;
  readonly hfsplay: HfsPlayAdapter;
  readonly launchbox: LaunchBoxAdapter;
  readonly launchboxStore: PrismaLaunchBoxStore;

  constructor(
    config: ConfigService,
    prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    const c = config.getOrThrow<ScraperConfig>("scraper");
    this.config = c;
    this.redactor = new Redactor(
      [
        c.screenscraper.devId,
        c.screenscraper.devPassword,
        c.screenscraper.password,
        c.regvault.apiKey,
        c.hfsplay.password,
        c.igdb.clientSecret,
        c.hfsplay.user && c.hfsplay.password
          ? Buffer.from(`${c.hfsplay.user}:${c.hfsplay.password}`).toString("base64")
          : "",
      ].filter(Boolean),
    );

    const policies: Record<ScrapeSourceId, RatePolicy> = {
      screenscraper: { concurrency: 1, intervalMs: 1000 },
      launchbox: { concurrency: 2, intervalMs: 250 },
      regvault: c.regvault.apiKey
        ? { concurrency: 4, intervalMs: 20 }
        : { concurrency: 2, intervalMs: 600, dailyLimit: 1000 },
      hfsplay: { concurrency: 1, intervalMs: 1000 },
      igdb: { concurrency: 8, intervalMs: 250 },
    };
    const fetchFn: FetchLike = (input, init) => this.fetch(input, init);
    const context = (source: ScrapeSourceId): HttpContext => {
      const limiter = new RateLimiter(source, policies[source], {
        increment: async (name, day) => {
          try {
            return await this.redis.incrementDaily(name, day);
          } catch {
            this.logger.warn("无法写入 Redis 每日请求计数，改用进程内计数");
            return 0;
          }
        },
      });
      limiter.onPause((kind, until) => {
        void this.redis.setPause(source, kind, until).catch(() => undefined);
      });
      this.limiters.set(source, limiter);
      return {
        fetch: fetchFn,
        limiter,
        redactor: this.redactor,
        timeoutMs: c.httpTimeoutMs,
      };
    };

    this.screenscraper = new ScreenScraperAdapter(c.screenscraper, context("screenscraper"));
    this.launchboxStore = new PrismaLaunchBoxStore(prisma);
    this.launchbox = new LaunchBoxAdapter(c.launchbox, context("launchbox"), this.launchboxStore);
    this.hfsplay = new HfsPlayAdapter(c.hfsplay, context("hfsplay"));
    this.adapters.set("screenscraper", this.screenscraper);
    this.adapters.set("launchbox", this.launchbox);
    this.adapters.set("regvault", new RegVaultAdapter(c.regvault, context("regvault")));
    this.adapters.set("hfsplay", this.hfsplay);
    this.adapters.set("igdb", new IgdbAdapter(c.igdb, context("igdb")));
  }

  fetch(input: string | URL, init?: RequestInit): Promise<Response> {
    return globalThis.fetch(input, init);
  }

  adapter(source: ScrapeSourceId): ScrapeAdapter {
    const adapter = this.adapters.get(source);
    if (!adapter) throw new ApiError(422, "SOURCE_UNKNOWN", "未知的刮削来源");
    return adapter;
  }

  limiter(source: ScrapeSourceId): RateLimiter {
    return this.limiters.get(source)!;
  }

  async require(source: ScrapeSourceId): Promise<ScrapeAdapter> {
    const adapter = this.adapter(source);
    if (!(await adapter.isConfigured())) {
      throw new ApiError(409, "SOURCE_NOT_CONFIGURED", "这个刮削来源尚未配置", {
        source,
      });
    }
    return adapter;
  }

  async restorePauses(): Promise<void> {
    for (const source of SCRAPE_SOURCES) {
      const pause = await this.redis.getPause(source);
      if (pause) {
        const limiter = this.limiter(source);
        if (pause.until > limiter.pausedUntil) limiter.pause(pause.kind, pause.until);
      }
    }
  }

  message(error: unknown): string {
    if (error instanceof ScrapeError || error instanceof ApiError) {
      return this.redactor.text(error.message);
    }
    if (error instanceof Error) {
      // 数据库等内部错误不把完整内容写入任务日志。
      const name = error.name || "Error";
      return this.redactor.text(`处理失败（${name}）`);
    }
    return "处理失败";
  }

  async mediaRequest(source: ScrapeSourceId, value: string): Promise<{
    url: string;
    headers: Record<string, string>;
  }> {
    if (source === "screenscraper") {
      return { url: this.screenscraper.authorizeMedia(value), headers: {} };
    }
    if (source === "hfsplay") {
      return { url: value, headers: await this.hfsplay.mediaHeaders(value) };
    }
    if (source === "regvault" && this.config.regvault.apiKey && this.config.regvault.baseUrl) {
      if (new URL(value).origin === new URL(this.config.regvault.baseUrl).origin) {
        return {
          url: value,
          headers: { Authorization: `Bearer ${this.config.regvault.apiKey}` },
        };
      }
    }
    return { url: value, headers: {} };
  }
}

import path from "node:path";
import { parseEnv, type Env } from "./env";

export interface ScraperConfig {
  workerEnabled: boolean;
  maxAttempts: number;
  retryDelayMs: number;
  mediaMaxBytes: number;
  httpTimeoutMs: number;
  screenscraper: {
    devId: string;
    devPassword: string;
    softname: string;
    user: string;
    password: string;
  };
  launchbox: {
    archiveUrl: string;
    refreshHours: number;
  };
  regvault: {
    baseUrl: string;
    apiKey: string;
  };
  hfsplay: {
    baseUrl: string;
    user: string;
    password: string;
  };
  igdb: {
    clientId: string;
    clientSecret: string;
  };
}

export function scraperConfig(env: Env): ScraperConfig {
  return {
    workerEnabled: env.SCRAPE_WORKER_ENABLED === "true",
    maxAttempts: env.SCRAPE_MAX_ATTEMPTS,
    retryDelayMs: env.SCRAPE_RETRY_DELAY_MS,
    mediaMaxBytes: env.SCRAPE_MEDIA_MAX_SIZE_MB * 1024 * 1024,
    httpTimeoutMs: env.SCRAPE_HTTP_TIMEOUT_MS,
    screenscraper: {
      devId: env.SCREENSCRAPER_DEV_ID,
      devPassword: env.SCREENSCRAPER_DEV_PASSWORD,
      softname: env.SCREENSCRAPER_SOFTNAME || "emucapsule",
      user: env.SCREENSCRAPER_USER,
      password: env.SCREENSCRAPER_PASSWORD,
    },
    launchbox: {
      archiveUrl: env.LAUNCHBOX_METADATA_ARCHIVE_URL,
      refreshHours: env.LAUNCHBOX_REFRESH_HOURS,
    },
    regvault: {
      baseUrl: env.REGVAULT_API_BASE,
      apiKey: env.REGVAULT_API_KEY,
    },
    hfsplay: {
      baseUrl: env.HFSPLAY_API_BASE,
      user: env.HFSPLAY_USER,
      password: env.HFSPLAY_PASSWORD,
    },
    igdb: {
      clientId: env.IGDB_CLIENT_ID,
      clientSecret: env.IGDB_CLIENT_SECRET,
    },
  };
}

export interface AppConfig {
  nodeEnv: Env["NODE_ENV"];
  port: number;
  apiPrefix: string;
  corsOrigins: string[];
  databaseUrl: string;
  redisUrl: string;
  storageDriver: Env["STORAGE_DRIVER"];
  storageLocalRoot: string;
  catalog: { directory: string; enabled: boolean; custom: boolean };
  maxUploadBytes: number;
  downloadUrlTtlSeconds: number;
  auth: {
    username: string;
    password: string;
    tokenSecret: string;
    tokenTtlSeconds: number;
  };
  scraper: ScraperConfig;
  scrape: {
    screenscraper: boolean;
    regvault: boolean;
    hfsplay: boolean;
    igdb: boolean;
  };
}

export function configuration(): AppConfig {
  const env = parseEnv(process.env);
  return {
    nodeEnv: env.NODE_ENV,
    port: env.PORT,
    apiPrefix: env.API_PREFIX,
    corsOrigins: env.CORS_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    storageDriver: env.STORAGE_DRIVER,
    storageLocalRoot: env.STORAGE_LOCAL_ROOT,
    catalog: {
      enabled: env.CATALOG_ENABLED === "true",
      custom: Boolean(env.CATALOG_DIR),
      directory: path.resolve(
        __dirname,
        "../../../..",
        env.CATALOG_DIR || "config/catalogs",
      ),
    },
    maxUploadBytes: env.MAX_UPLOAD_SIZE_MB * 1024 * 1024,
    downloadUrlTtlSeconds: env.DOWNLOAD_URL_TTL_SECONDS,
    auth: {
      username: env.AUTH_USERNAME,
      password: env.AUTH_PASSWORD,
      tokenSecret: env.AUTH_TOKEN_SECRET,
      tokenTtlSeconds: env.AUTH_TOKEN_TTL_SECONDS,
    },
    scraper: scraperConfig(env),
    scrape: {
      screenscraper: Boolean(
        env.SCREENSCRAPER_DEV_ID &&
        env.SCREENSCRAPER_DEV_PASSWORD &&
        env.SCREENSCRAPER_USER &&
        env.SCREENSCRAPER_PASSWORD,
      ),
      regvault: Boolean(env.REGVAULT_API_BASE),
      hfsplay: Boolean(env.HFSPLAY_USER && env.HFSPLAY_PASSWORD),
      igdb: Boolean(env.IGDB_CLIENT_ID && env.IGDB_CLIENT_SECRET),
    },
  };
}

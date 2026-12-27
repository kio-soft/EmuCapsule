import { z } from "zod";

const optionalText = z.string().optional().default("");

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  API_PREFIX: z.string().min(1).default("api"),
  CORS_ORIGINS: z
    .string()
    .default(
      "http://127.0.0.1:1420,http://localhost:1420,http://tauri.localhost,https://tauri.localhost,tauri://localhost",
    ),
  AUTH_USERNAME: optionalText,
  AUTH_PASSWORD: optionalText,
  AUTH_TOKEN_SECRET: optionalText,
  AUTH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(2592000).default(86400),
  DOWNLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(86400).default(900),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().int().min(1).max(102400).default(8192),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  STORAGE_LOCAL_ROOT: z.string().min(1).default("./data/storage"),
  CATALOG_ENABLED: z.enum(["true", "false"]).default("true"),
  CATALOG_DIR: optionalText,
  S3_ENDPOINT: optionalText,
  S3_REGION: optionalText,
  S3_BUCKET: optionalText,
  S3_ACCESS_KEY: optionalText,
  S3_SECRET_KEY: optionalText,
  S3_FORCE_PATH_STYLE: z
    .enum(["true", "false"])
    .optional()
    .default("true"),
  SCREENSCRAPER_DEV_ID: optionalText,
  SCREENSCRAPER_DEV_PASSWORD: optionalText,
  SCREENSCRAPER_SOFTNAME: z.string().optional().default("emucapsule"),
  SCREENSCRAPER_USER: optionalText,
  SCREENSCRAPER_PASSWORD: optionalText,
  LAUNCHBOX_METADATA_ARCHIVE_URL: z
    .string()
    .optional()
    .default("https://gamesdb.launchbox-app.com/Metadata.zip"),
  REGVAULT_API_BASE: z.string().optional().default("https://api.regvault.org"),
  REGVAULT_API_KEY: optionalText,
  HFSPLAY_USER: optionalText,
  HFSPLAY_PASSWORD: optionalText,
  IGDB_CLIENT_ID: optionalText,
  IGDB_CLIENT_SECRET: optionalText,
  HFSPLAY_API_BASE: z.string().optional().default("https://db.hfsplay.fr/api/v1"),
  LAUNCHBOX_REFRESH_HOURS: z.coerce.number().int().min(1).default(168),
  SCRAPE_WORKER_ENABLED: z.enum(["true", "false"]).default("true"),
  SCRAPE_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  SCRAPE_RETRY_DELAY_MS: z.coerce.number().int().min(100).default(5000),
  SCRAPE_MEDIA_MAX_SIZE_MB: z.coerce.number().int().min(1).max(2048).default(100),
  SCRAPE_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${message}`);
  }
  return result.data;
}

export function validateEnv(config: Record<string, unknown>): Env {
  return parseEnv(config);
}

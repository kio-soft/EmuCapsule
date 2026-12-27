import {
  isRegion,
  type JsonValue,
  type Region,
  type ScrapeSourceId,
} from "@emucapsule/shared";

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type Obj = Record<string, unknown>;

export function obj(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : {};
}

export function arr(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return [];
}

export function str(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function textOf(value: unknown): string | null {
  const direct = str(value);
  if (direct !== null) return direct;
  const record = obj(value);
  return str(record.text) ?? str(record.name) ?? str(record.value);
}

export function yearOf(value: unknown): number | null {
  if (typeof value === "number") {
    if (value > 1000000000 || value < -1000000000) {
      return new Date(value * 1000).getUTCFullYear();
    }
    return Number.isInteger(value) && value >= 0 && value <= 9999 ? value : null;
  }
  if (typeof value === "string") {
    const match = /^(\d{4})/.exec(value.trim());
    if (match) return Number(match[1]);
  }
  return null;
}

const REGION_ALIASES: Record<string, Region> = {
  world: "world",
  wor: "world",
  ww: "world",
  worldwide: "world",
  jp: "jp",
  jpn: "jp",
  japan: "jp",
  ja: "jp",
  us: "us",
  usa: "us",
  na: "us",
  "north america": "us",
  "united states": "us",
  eu: "eu",
  eur: "eu",
  europe: "eu",
  pal: "eu",
  uk: "eu",
  de: "eu",
  fr: "eu",
  es: "eu",
  it: "eu",
  cn: "cn",
  chn: "cn",
  china: "cn",
  kr: "kr",
  kor: "kr",
  korea: "kr",
  "south korea": "kr",
  asia: "asia",
  asi: "asia",
};

export function normalizeRegion(value: unknown): Region | null {
  const raw = str(value);
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (key === "ss" || key === "none" || key === "unknown") return null;
  if (REGION_ALIASES[key]) return REGION_ALIASES[key];
  if (isRegion(key)) return key;
  return "other";
}

export function normalizeTitle(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[™®©]/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

const SENSITIVE = /^(devid|devpassword|ssid|sspassword|password|passwd|token|access_token|refresh_token|client_secret|client_id|api_key|apikey|authorization|secret)$/i;

export class Redactor {
  constructor(private readonly secrets: string[] = []) {}

  add(secret: string): void {
    if (secret) this.secrets.push(secret);
  }

  text(value: string): string {
    let result = value.split("\u0000").join("");
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      if (secret.length >= 3) {
        result = result.split(secret).join("[REDACTED]");
        const encoded = encodeURIComponent(secret);
        if (encoded !== secret) result = result.split(encoded).join("[REDACTED]");
      }
    }
    return result;
  }

  url(value: string): string {
    try {
      const url = new URL(value);
      let changed = false;
      for (const key of [...url.searchParams.keys()]) {
        if (SENSITIVE.test(key)) {
          url.searchParams.delete(key);
          changed = true;
        }
      }
      if (url.username || url.password) {
        url.username = "";
        url.password = "";
        changed = true;
      }
      return changed ? url.toString() : value;
    } catch {
      return this.text(value);
    }
  }

  json(value: unknown): JsonValue {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      if (/^https?:\/\//i.test(value)) return this.text(this.url(value));
      return this.text(value);
    }
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.map((item) => this.json(item));
    if (typeof value === "object") {
      const result: { [key: string]: JsonValue } = {};
      for (const [key, item] of Object.entries(value)) {
        if (SENSITIVE.test(key)) continue;
        result[key] = this.json(item);
      }
      return result;
    }
    return null;
  }
}

export class ScrapeError extends Error {
  constructor(
    message: string,
    public readonly source: ScrapeSourceId | "media",
    public readonly kind:
      | "disabled"
      | "not-found"
      | "rate-limit"
      | "quota"
      | "transient"
      | "permanent",
    public readonly status?: number,
    public readonly retryAt?: number,
  ) {
    super(message);
    this.name = "ScrapeError";
  }
}

export function nextDay(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + 1,
    0,
    0,
    5,
  );
}

export interface RatePolicy {
  concurrency: number;
  intervalMs: number;
  dailyLimit?: number;
}

export interface DailyCounter {
  increment(source: string, day: string): Promise<number>;
}

export class RateLimiter {
  private active = 0;
  private nextAt = 0;
  private blockedUntil = 0;
  private blockedKind: "rate-limit" | "quota" = "rate-limit";
  private failures = 0;
  private chain: Promise<void> = Promise.resolve();
  private waiters: Array<() => void> = [];
  private day = "";
  private count = 0;
  private onChange?: (concurrency: number) => void;

  constructor(
    public readonly source: ScrapeSourceId | "media",
    private policy: RatePolicy,
    private readonly counter?: DailyCounter,
  ) {}

  get concurrency(): number {
    return this.policy.concurrency;
  }

  configure(policy: Partial<RatePolicy>): void {
    this.policy = { ...this.policy, ...policy };
    this.onChange?.(this.policy.concurrency);
    this.wake();
  }

  onConcurrencyChange(fn: (concurrency: number) => void): void {
    this.onChange = fn;
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  private pauseListener?: (kind: "rate-limit" | "quota", until: number) => void;

  onPause(fn: (kind: "rate-limit" | "quota", until: number) => void): void {
    this.pauseListener = fn;
  }

  get pausedUntil(): number {
    return this.blockedUntil;
  }

  pause(kind: "rate-limit" | "quota", until: number): void {
    if (until >= this.blockedUntil) {
      this.blockedUntil = until;
      this.blockedKind = kind;
      this.pauseListener?.(kind, until);
    }
  }

  rateLimited(retryAfterMs?: number): ScrapeError {
    this.failures++;
    const delay =
      retryAfterMs ?? Math.min(60000, 1000 * 2 ** Math.min(this.failures - 1, 6));
    this.policy.concurrency = Math.max(1, this.policy.concurrency - 1);
    this.onChange?.(this.policy.concurrency);
    const until = Date.now() + delay;
    this.pause("rate-limit", until);
    return new ScrapeError(
      `${this.source} 请求过于频繁，稍后重试`,
      this.source,
      "rate-limit",
      429,
      until,
    );
  }

  quotaExceeded(status?: number): ScrapeError {
    const until = nextDay();
    this.pause("quota", until);
    return new ScrapeError(
      `${this.source} 当日额度已用尽`,
      this.source,
      "quota",
      status,
      until,
    );
  }

  private checkBlocked(): void {
    if (this.blockedUntil > Date.now()) {
      throw new ScrapeError(
        this.blockedKind === "quota"
          ? `${this.source} 当日额度已用尽`
          : `${this.source} 请求过于频繁，稍后重试`,
        this.source,
        this.blockedKind,
        this.blockedKind === "rate-limit" ? 429 : undefined,
        this.blockedUntil,
      );
    }
  }

  private async acquire(): Promise<void> {
    while (this.active >= this.policy.concurrency) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.checkBlocked();
    await this.acquire();
    try {
      // 串行安排请求开始时间，保证请求间隔。
      const previous = this.chain;
      let release!: () => void;
      this.chain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        this.checkBlocked();
        const wait = this.nextAt - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        this.checkBlocked();

        const day = new Date().toISOString().slice(0, 10);
        if (day !== this.day) {
          this.day = day;
          this.count = 0;
        }
        this.count++;
        let count = this.count;
        if (this.counter && this.policy.dailyLimit !== undefined) {
          count = Math.max(this.count, await this.counter.increment(this.source, day));
        }
        if (this.policy.dailyLimit !== undefined && count > this.policy.dailyLimit) {
          throw this.quotaExceeded();
        }
        this.nextAt = Date.now() + this.policy.intervalMs;
      } finally {
        release();
      }
      const result = await fn();
      this.failures = 0;
      return result;
    } finally {
      this.active--;
      this.wake();
    }
  }
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return undefined;
}

export function responseError(
  limiter: RateLimiter,
  response: Response,
): ScrapeError {
  const status = response.status;
  if (status === 429) {
    const error = limiter.rateLimited(
      parseRetryAfter(response.headers.get("retry-after")),
    );
    return error;
  }
  if (status === 430 || status === 431) return limiter.quotaExceeded(status);
  if (status === 404 || status === 410) {
    return new ScrapeError(
      `${limiter.source} 找不到对应资料（HTTP ${status}）`,
      limiter.source,
      "not-found",
      status,
    );
  }
  if (status === 408 || status === 425 || status >= 500) {
    return new ScrapeError(
      `${limiter.source} 请求失败（HTTP ${status}）`,
      limiter.source,
      "transient",
      status,
    );
  }
  return new ScrapeError(
    `${limiter.source} 请求被拒绝（HTTP ${status}）`,
    limiter.source,
    "permanent",
    status,
  );
}

export interface HttpContext {
  fetch: FetchLike;
  limiter: RateLimiter;
  redactor: Redactor;
  timeoutMs: number;
}

export async function requestJson(
  ctx: HttpContext,
  url: string | URL,
  init: RequestInit = {},
): Promise<unknown> {
  return ctx.limiter.run(async () => {
    let response: Response;
    try {
      response = await ctx.fetch(url, {
        ...init,
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });
    } catch {
      throw new ScrapeError(
        `${ctx.limiter.source} 网络请求失败或超时`,
        ctx.limiter.source,
        "transient",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw responseError(ctx.limiter, response);
    }
    let body: string;
    try {
      body = await response.text();
    } catch {
      throw new ScrapeError(
        `${ctx.limiter.source} 读取响应失败`,
        ctx.limiter.source,
        "transient",
      );
    }
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new ScrapeError(
        `${ctx.limiter.source} 返回了无法解析的响应（HTTP ${response.status}）`,
        ctx.limiter.source,
        "transient",
        response.status,
      );
    }
  });
}

export function absoluteUrl(value: unknown, base?: string): string | null {
  const raw = str(value);
  if (!raw) return null;
  try {
    const url = base ? new URL(raw.startsWith("//") ? `https:${raw}` : raw, base) : new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

/** 小型缓存，避免详情和媒体列表重复请求同一来源。 */
export class DetailCache<T> {
  private readonly values = new Map<string, { value: T; expires: number }>();

  get(key: string): T | undefined {
    const entry = this.values.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.values.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.values.size >= 200) {
      const first = this.values.keys().next().value;
      if (first !== undefined) this.values.delete(first);
    }
    this.values.set(key, { value, expires: Date.now() + 60_000 });
  }
}

export function put(
  target: Record<string, string>,
  key: string,
  value: unknown,
): void {
  const text = textOf(value);
  if (text) target[key] = text;
}

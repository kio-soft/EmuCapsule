import {
  Global,
  Injectable,
  Module,
  OnModuleDestroy,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "node:crypto";
import { Queue, type ConnectionOptions, type JobsOptions } from "bullmq";
import Redis from "ioredis";
import type { ScrapeSourceId } from "@emucapsule/shared";

export interface ScrapeQueueData {
  jobId: string;
  source: ScrapeSourceId;
  scope: string;
  ids: string[];
  mode: string;
  mediaId?: string;
  attempts?: number;
  force?: boolean;
}

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly url: string;
  private readonly queues = new Map<string, Queue<ScrapeQueueData>>();
  private client: Redis | undefined;

  connection(worker = false): ConnectionOptions {
    const options = this.options();
    if (worker && options && typeof options === "object") {
      return { ...options, maxRetriesPerRequest: null } as ConnectionOptions;
    }
    return options;
  }

  queue(name: string): Queue<ScrapeQueueData> {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue<ScrapeQueueData>(name, { connection: this.options() });
      queue.on("error", () => undefined);
      this.queues.set(name, queue);
    }
    return queue;
  }

  async add(
    name: string,
    jobName: string,
    data: ScrapeQueueData,
    options: JobsOptions = {},
  ): Promise<string> {
    const queue = this.queue(name);
    const jobId = options.jobId ?? `task-${randomUUID()}`;
    await timeout(
      queue.add(jobName, data, {
        removeOnComplete: true,
        removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
        ...options,
        jobId,
      }),
      5000,
    );
    return jobId;
  }

  private redis(): Redis {
    if (!this.client) {
      this.client = new Redis(this.url, {
        lazyConnect: true,
        connectTimeout: 1500,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });
      this.client.on("error", () => undefined);
    }
    return this.client;
  }

  private async ready(): Promise<Redis> {
    const client = this.redis();
    if (client.status === "wait" || client.status === "end") {
      await timeout(client.connect(), 2000);
    }
    return client;
  }

  async incrementDaily(source: string, day: string): Promise<number> {
    const client = await this.ready();
    const key = `emucapsule:scrape:daily:${source}:${day}`;
    const result = await timeout(
      client.multi().incr(key).expire(key, 2 * 24 * 3600).exec(),
      3000,
    );
    const value = result?.[0]?.[1];
    if (typeof value !== "number") throw new Error("Redis counter failed");
    return value;
  }

  async setPause(source: string, kind: "rate-limit" | "quota", until: number): Promise<void> {
    const ttl = until - Date.now();
    if (ttl <= 0) return;
    const client = await this.ready();
    await timeout(
      client.set(
        `emucapsule:scrape:pause:${source}`,
        JSON.stringify({ kind, until }),
        "PX",
        Math.ceil(ttl),
      ),
      3000,
    );
  }

  async getPause(source: string): Promise<{ kind: "rate-limit" | "quota"; until: number } | null> {
    const client = await this.ready();
    const value = await timeout(client.get(`emucapsule:scrape:pause:${source}`), 3000);
    if (!value) return null;
    const parsed = JSON.parse(value) as { kind: "rate-limit" | "quota"; until: number };
    return parsed.until > Date.now() ? parsed : null;
  }

  constructor(config: ConfigService) {
    this.url = config.getOrThrow<string>("redisUrl");
  }

  private options(): ConnectionOptions {
    const parsed = new URL(this.url);
    const db = parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;
    return {
      host: parsed.hostname.replace(/^\[|\]$/g, ""),
      port: parsed.port ? Number(parsed.port) : 6379,
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
      db: Number.isInteger(db) ? db : 0,
      ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
      connectTimeout: 1500,
      maxRetriesPerRequest: 1,
    };
  }

  async ping(): Promise<void> {
    const client = new Redis(this.url, {
      lazyConnect: true,
      connectTimeout: 1500,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    client.on("error", () => undefined);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          await client.connect();
          await client.ping();
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Redis timeout")), 2000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      client.disconnect();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.client?.disconnect();
    await Promise.allSettled(
      [...this.queues.values()].map(async (queue) => {
        await Promise.race([
          queue.close(),
          new Promise((resolve) => setTimeout(resolve, 1000).unref()),
        ]);
      }),
    );
  }
}

async function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

@Global()
@Module({
  providers: [RedisService],
  exports: [RedisService],
})
export class RedisModule {}

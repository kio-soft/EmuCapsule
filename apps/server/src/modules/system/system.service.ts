import { Injectable } from "@nestjs/common";
import type { HealthReport, HealthStatus } from "@emucapsule/shared";
import { RedisService } from "../../common/redis.service";
import { PrismaService } from "../../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";

async function check(fn: () => Promise<unknown>): Promise<HealthStatus> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Health check timeout")), 3000);
      }),
    ]);
    return "ok";
  } catch {
    return "error";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

@Injectable()
export class SystemService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly storage: StorageService,
  ) {}

  async health(): Promise<HealthReport> {
    const [database, redis, storage] = await Promise.all([
      check(() => this.prisma.$queryRaw`SELECT 1`),
      check(() => this.redis.ping()),
      check(() => this.storage.check()),
    ]);
    const failed: string[] = [];
    if (database !== "ok") failed.push("数据库");
    if (redis !== "ok") failed.push("Redis");
    if (storage !== "ok") failed.push("存储目录");
    return {
      status: failed.length === 0 ? "ok" : "error",
      checks: { database, redis, storage },
      ...(failed.length > 0
        ? { message: `${failed.join("、")}不可用` }
        : {}),
    };
  }
}

import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from "@nestjs/common";
import {
  isScrapeSourceId,
  MEDIA_TYPES,
  SCRAPE_SOURCES,
  type ScrapeCandidate,
  type ScrapeDetail,
  type ScrapeSourceId,
} from "@emucapsule/shared";
import { Prisma, type MediaAsset, type Rom, type ScrapeItem, type ScrapeJob } from "@prisma/client";
import { DelayedError, UnrecoverableError, Worker, type Job } from "bullmq";
import { CronExpressionParser } from "cron-parser";
import { ApiError, notFound } from "../../common/errors";
import { RedisService, type ScrapeQueueData } from "../../common/redis.service";
import { PrismaService, type Tx } from "../../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { obj, ScrapeError } from "./adapters/common";
import { samePlatform } from "./adapters/platforms";
import { MediaFetchService } from "./media-fetch.service";
import {
  assignMedia,
  chooseCandidate,
  fillGame,
  fillRelease,
  mediaKey,
  type MappingContext,
  type MediaOwner,
} from "./scrape-mapping";
import { ScrapeRegistry, SOURCE_LABELS } from "./scrape-registry";

export const SCRAPE_SCOPES = ["game", "release", "rom", "platform", "library"] as const;
export type ScrapeScope = (typeof SCRAPE_SCOPES)[number];

export interface CreateScrapeJob {
  source: ScrapeSourceId;
  scope: ScrapeScope;
  ids: string[];
  mode: "fill-gaps";
}

const ACTIVE = ["queued", "running", "retrying", "paused"];
const QUEUE_STATES = ["waiting", "active", "delayed", "paused", "prioritized", "waiting-children"] as const;

export function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}

export function nextCron(cron: string, timezone: string, from = new Date()): Date {
  try {
    return CronExpressionParser.parse(cron, { tz: timezone, currentDate: from })
      .next()
      .toDate();
  } catch {
    throw new ApiError(400, "VALIDATION_FAILED", "定时表达式或时区无效", {
      cron: "请提供有效的 cron 表达式和时区",
    });
  }
}

function ownerOf(media: MediaOwner): MediaOwner {
  return { gameId: media.gameId, releaseId: media.releaseId, romId: media.romId };
}

interface LoadedTarget {
  game: Prisma.GameGetPayload<{
    include: {
      platform: true;
      releases: { include: { roms: { include: { rom: true } } } };
      sources: true;
    };
  }>;
  context: MappingContext;
  roms: Rom[];
  titles: string[];
}

@Injectable()
export class ScrapeService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(ScrapeService.name);
  private readonly workers: Worker<ScrapeQueueData>[] = [];
  private readonly activeJobs = new Set<string>();
  private readonly activeMedia = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopping = false;
  private lastRecovery = 0;
  private lastWorkerError = 0;

  private workerError(error: Error): void {
    const now = Date.now();
    if (now - this.lastWorkerError < 30_000) return;
    this.lastWorkerError = now;
    const code = (error as NodeJS.ErrnoException).code;
    const message = error.message || code || "未知错误";
    this.logger.warn(`刮削队列连接异常：${this.registry.redactor.text(message)}`);
  }
  launchboxImport: {
    status: "idle" | "queued" | "running" | "completed" | "failed";
    error: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
  } = { status: "idle", error: null, startedAt: null, finishedAt: null };

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly registry: ScrapeRegistry,
    private readonly mediaFetch: MediaFetchService,
    private readonly storage: StorageService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.registry.config.workerEnabled) return;
    for (const source of SCRAPE_SOURCES) {
      const limiter = this.registry.limiter(source);
      const worker = new Worker<ScrapeQueueData>(
        `scrape.${source}`,
        (job, token) => this.handleScrape(job, token),
        {
          connection: this.redis.connection(true),
          concurrency: limiter.concurrency,
        },
      );
      limiter.onConcurrencyChange((concurrency) => {
        worker.concurrency = Math.max(1, concurrency);
      });
      worker.on("error", (error) => this.workerError(error));
      this.workers.push(worker);
    }
    const mediaWorker = new Worker<ScrapeQueueData>(
      "media.fetch",
      (job, token) => this.handleMedia(job, token),
      { connection: this.redis.connection(true), concurrency: 4 },
    );
    mediaWorker.on("error", (error) => this.workerError(error));
    this.workers.push(mediaWorker);

    this.timer = setInterval(() => void this.tick(), 5000);
    this.timer.unref();
    void this.tick();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled(this.workers.map((worker) => worker.close()));
  }

  async validateTargets(tx: Tx, input: CreateScrapeJob): Promise<string[]> {
    const ids = [...new Set(input.ids)];
    if (input.scope === "library") {
      if (ids.length > 0) {
        throw new ApiError(422, "SCRAPE_SCOPE_INVALID", "整库任务的 ids 必须为空");
      }
      return ids;
    }
    if (ids.length === 0) {
      throw new ApiError(400, "VALIDATION_FAILED", "请提供要刮削的条目标识", {
        ids: "不能为空",
      });
    }
    const where = { id: { in: ids } };
    const count =
      input.scope === "game"
        ? await tx.game.count({ where })
        : input.scope === "release"
          ? await tx.release.count({ where })
          : input.scope === "rom"
            ? await tx.rom.count({ where })
            : await tx.platform.count({ where });
    if (count !== ids.length) {
      throw new ApiError(404, "SCRAPE_TARGET_NOT_FOUND", "部分刮削目标不存在");
    }
    return ids;
  }

  async createJob(input: CreateScrapeJob, scheduleId?: string): Promise<ScrapeJob> {
    await this.registry.require(input.source);
    const job = await this.prisma.write(async (tx) => {
      const ids = await this.validateTargets(tx, input);
      await tx.scrapeSource.upsert({
        where: { id: input.source },
        update: { note: null },
        create: { id: input.source, label: SOURCE_LABELS[input.source] },
      });
      return tx.scrapeJob.create({
        data: {
          source: input.source,
          scope: input.scope,
          mode: input.mode,
          status: "queued",
          targetIds: ids,
          progressTotal:
            input.scope === "platform" || input.scope === "library" ? 0 : ids.length,
          scheduleId: scheduleId ?? null,
          logs: { create: { level: "info", message: "刮削任务已创建" } },
        },
      });
    });
    try {
      await this.redis.ping();
      await this.enqueueJob(job);
    } catch {
      await this.prisma.scrapeJob.update({
        where: { id: job.id },
        data: {
          status: "failed",
          finishedAt: new Date(),
          logs: { create: { level: "error", message: "任务队列暂时不可用" } },
        },
      });
      throw new ApiError(503, "QUEUE_UNAVAILABLE", "任务队列暂时不可用", {
        jobId: job.id,
      });
    }
    return (await this.prisma.scrapeJob.findUnique({ where: { id: job.id } })) ?? job;
  }

  private queueData(job: ScrapeJob): ScrapeQueueData {
    if (!isScrapeSourceId(job.source)) {
      throw new UnrecoverableError("未知的刮削来源");
    }
    return {
      jobId: job.id,
      source: job.source,
      scope: job.scope,
      ids: job.targetIds,
      mode: job.mode,
    };
  }

  private async enqueueJob(job: ScrapeJob, delay = 0): Promise<void> {
    await this.redis.add(`scrape.${job.source}`, "fill-gaps", this.queueData(job), {
      attempts: this.registry.config.maxAttempts,
      backoff: { type: "exponential", delay: this.registry.config.retryDelayMs },
      ...(delay > 0 ? { delay } : {}),
    });
  }

  private async enqueueMedia(media: MediaAsset): Promise<void> {
    if (!isScrapeSourceId(media.source) || !media.scrapeJobId) return;
    await this.redis.add(
      "media.fetch",
      "fetch",
      {
        jobId: media.scrapeJobId,
        source: media.source,
        scope: "media",
        ids: [],
        mode: "fill-gaps",
        mediaId: media.id,
        attempts: 0,
      },
      {
        attempts: this.registry.config.maxAttempts,
        backoff: { type: "exponential", delay: this.registry.config.retryDelayMs },
      },
    );
  }

  private async dispatchMedia(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const rows = await this.prisma.mediaAsset.findMany({
      where: { id: { in: ids }, status: "pending" },
    });
    for (const media of rows) {
      try {
        await this.enqueueMedia(media);
      } catch {
        if (media.scrapeJobId) {
          await this.log(
            media.scrapeJobId,
            "warn",
            `媒体 ${media.id} 暂时无法入队，稍后自动恢复`,
          );
        }
      }
    }
  }

  private async log(
    jobId: string,
    level: "info" | "warn" | "error",
    message: string,
    tx: Tx | PrismaService = this.prisma,
  ): Promise<void> {
    await tx.scrapeLog.create({
      data: {
        jobId,
        level,
        message: this.registry.redactor.text(message).slice(0, 2000),
      },
    });
  }

  private backoff(attempt: number): number {
    return Math.min(
      5 * 60 * 1000,
      this.registry.config.retryDelayMs * 2 ** Math.max(0, attempt - 1),
    );
  }

  private async delay(
    job: Job<ScrapeQueueData>,
    token: string | undefined,
    until: number,
  ): Promise<never> {
    await job.moveToDelayed(Math.max(Date.now() + 50, until), token);
    throw new DelayedError();
  }

  private async restorePause(source: ScrapeSourceId): Promise<void> {
    try {
      const pause = await this.redis.getPause(source);
      const limiter = this.registry.limiter(source);
      if (pause && pause.until > limiter.pausedUntil) {
        limiter.pause(pause.kind, pause.until);
      }
    } catch {
      // Redis 暂时不可读时使用进程内状态。
    }
  }

  private async handleScrape(job: Job<ScrapeQueueData>, token?: string): Promise<void> {
    if (job.name === "launchbox-import") {
      await this.handleLaunchBox(job, token);
      return;
    }
    const id = job.data.jobId;
    if (this.activeJobs.has(id)) {
      await this.delay(job, token, Date.now() + 2000);
      return;
    }
    this.activeJobs.add(id);
    try {
      await this.processJob(job, token);
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      const current = await this.prisma.scrapeJob.findUnique({ where: { id } });
      if (current) {
        const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        await this.log(id, final ? "error" : "warn", this.registry.message(error));
        if (final) {
          await this.prisma.write(async (tx) => {
            await tx.scrapeItem.updateMany({
              where: { jobId: id, status: "pending" },
              data: {
                status: "failed",
                result: json({ error: this.registry.message(error) }),
              },
            });
            await tx.scrapeJob.update({
              where: { id },
              data: { initialized: true, status: "failed", finishedAt: new Date(), resumeAt: null },
            });
          });
        } else {
          await this.prisma.scrapeJob.update({
            where: { id },
            data: { status: "retrying" },
          });
        }
      }
      throw new Error(this.registry.message(error));
    } finally {
      this.activeJobs.delete(id);
    }
  }

  private async initialize(job: ScrapeJob): Promise<void> {
    if (job.initialized) return;
    await this.prisma.write(async (tx) => {
      let items: Array<{ jobId: string; scope: string; targetId: string; gameId: string | null }> = [];
      if (job.scope === "game" || job.scope === "platform" || job.scope === "library") {
        const games = await tx.game.findMany({
          where:
            job.scope === "game"
              ? { id: { in: job.targetIds } }
              : job.scope === "platform"
                ? {
                    platformId: { in: job.targetIds },
                    OR: [
                      { catalogHidden: false },
                      { releases: { some: { catalogKey: null } } },
                    ],
                  }
                : {
                    OR: [
                      { catalogHidden: false },
                      { releases: { some: { catalogKey: null } } },
                    ],
                  },
          select: { id: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        items = games.map((game) => ({
          jobId: job.id,
          scope: "game",
          targetId: game.id,
          gameId: game.id,
        }));
        if (job.scope === "game") {
          const found = new Set(games.map((g) => g.id));
          for (const id of job.targetIds) {
            if (!found.has(id)) {
              items.push({ jobId: job.id, scope: "game", targetId: id, gameId: null });
            }
          }
        }
      } else if (job.scope === "release") {
        const releases = await tx.release.findMany({
          where: { id: { in: job.targetIds } },
          select: { id: true, gameId: true },
        });
        items = job.targetIds.map((id) => ({
          jobId: job.id,
          scope: "release",
          targetId: id,
          gameId: releases.find((r) => r.id === id)?.gameId ?? null,
        }));
      } else if (job.scope === "rom") {
        for (const id of job.targetIds) {
          const rom = await tx.rom.findUnique({
            where: { id },
            include: {
              releases: {
                include: { release: true },
                orderBy: { releaseId: "asc" },
              },
            },
          });
          const games = [...new Set(rom?.releases.map((r) => r.release.gameId) ?? [])];
          items.push({
            jobId: job.id,
            scope: "rom",
            targetId: id,
            gameId: games.length === 1 ? games[0]! : null,
          });
          if (games.length > 1) {
            await this.log(job.id, "warn", `ROM ${id} 关联了多个游戏，请改为按游戏刮削`, tx);
          }
        }
      }
      for (let i = 0; i < items.length; i += 1000) {
        await tx.scrapeItem.createMany({
          data: items.slice(i, i + 1000),
          skipDuplicates: true,
        });
      }
      await tx.scrapeJob.update({
        where: { id: job.id },
        data: { initialized: true, progressTotal: items.length },
      });
    });
  }

  private async pauseJob(
    dbJob: ScrapeJob,
    queueJob: Job<ScrapeQueueData>,
    token: string | undefined,
    error: ScrapeError,
  ): Promise<never> {
    const until = error.retryAt ?? Date.now() + this.backoff(1);
    await this.prisma.scrapeJob.update({
      where: { id: dbJob.id },
      data: {
        status: "paused",
        resumeAt: new Date(until),
        logs: {
          create: {
            level: "warn",
            message: `${this.registry.message(error)}；预计 ${new Date(until).toISOString()} 继续`,
          },
        },
      },
    });
    return this.delay(queueJob, token, until);
  }

  private async processJob(queueJob: Job<ScrapeQueueData>, token?: string): Promise<void> {
    let job = await this.prisma.scrapeJob.findUnique({ where: { id: queueJob.data.jobId } });
    if (!job || !ACTIVE.includes(job.status)) return;
    if (!isScrapeSourceId(job.source)) throw new UnrecoverableError("未知的刮削来源");
    const source = job.source;
    const adapter = this.registry.adapter(source);

    await this.restorePause(source);
    const limiter = this.registry.limiter(source);
    if (limiter.pausedUntil > Date.now()) {
      await this.prisma.scrapeJob.update({
        where: { id: job.id },
        data: { status: "paused", resumeAt: new Date(limiter.pausedUntil) },
      });
      await this.delay(queueJob, token, limiter.pausedUntil);
    }

    await this.initialize(job);
    job = await this.prisma.scrapeJob.update({
      where: { id: job.id },
      data: { status: "running", resumeAt: null, finishedAt: null, attempts: { increment: 1 } },
    });

    if (!(await adapter.isConfigured())) {
      await this.failRemaining(job.id, "这个刮削来源尚未配置");
      await this.finalize(job.id);
      return;
    }

    if (source === "launchbox") {
      try {
        await this.registry.launchbox.prepare();
      } catch (error) {
        if (isLimited(error)) await this.pauseJob(job, queueJob, token, error);
        if (!(await adapter.isConfigured())) throw error;
        await this.log(job.id, "warn", `LaunchBox 索引刷新失败，继续使用已有索引：${this.registry.message(error)}`);
      }
    }

    while (!this.stopping) {
      const item = await this.prisma.scrapeItem.findFirst({
        where: { jobId: job.id, status: "pending" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (!item) break;
      try {
        await this.processItem(job, item, source);
      } catch (error) {
        if (error instanceof DelayedError) throw error;
        if (isLimited(error)) {
          await this.pauseJob(job, queueJob, token, error);
        }
        const previous = obj(item.result);
        const attempts = (typeof previous.attempts === "number" ? previous.attempts : 0) + 1;
        const message = this.registry.message(error);
        const retryable =
          !(error instanceof ScrapeError) ||
          error.kind === "transient";
        // 明确的业务错误不重试。
        const canRetry =
          retryable &&
          !(error instanceof ApiError) &&
          attempts < this.registry.config.maxAttempts;

        if (error instanceof ScrapeError && error.kind === "not-found") {
          await this.prisma.scrapeItem.update({
            where: { id: item.id },
            data: { status: "not-found", result: json({ error: message }) },
          });
          await this.log(job.id, "warn", `${item.targetId}：${message}`);
        } else if (canRetry) {
          const until = Date.now() + this.backoff(attempts);
          await this.prisma.scrapeItem.update({
            where: { id: item.id },
            data: { result: json({ attempts, error: message }) },
          });
          await this.prisma.scrapeJob.update({
            where: { id: job.id },
            data: { status: "retrying", resumeAt: new Date(until) },
          });
          await this.log(
            job.id,
            "warn",
            `${item.targetId}：${message}；将进行第 ${attempts + 1} 次尝试`,
          );
          await this.delay(queueJob, token, until);
        } else {
          await this.prisma.scrapeItem.update({
            where: { id: item.id },
            data: { status: "failed", result: json({ attempts, error: message }) },
          });
          await this.log(job.id, "error", `${item.targetId}：${message}`);
          if (error instanceof ScrapeError && error.kind === "disabled") {
            await this.failRemaining(job.id, message);
          }
        }
      }
      await this.updateProgress(job.id);
    }

    if (this.stopping) {
      await this.delay(queueJob, token, Date.now() + 1000);
    }
    await this.finalize(job.id);
  }

  private async failRemaining(jobId: string, message: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      await tx.scrapeItem.updateMany({
        where: { jobId, status: "pending" },
        data: { status: "failed", result: json({ error: message }) },
      });
      await this.log(jobId, "error", message, tx);
    });
  }

  private async updateProgress(jobId: string, tx: Tx | PrismaService = this.prisma): Promise<void> {
    const total = await tx.scrapeItem.count({ where: { jobId } });
    const done = await tx.scrapeItem.count({
      where: { jobId, status: { notIn: ["pending"] } },
    });
    await tx.scrapeJob.update({
      where: { id: jobId },
      data: { progressDone: done, progressTotal: total },
    });
  }

  private async loadTarget(tx: Tx | PrismaService, item: ScrapeItem): Promise<LoadedTarget | null> {
    if (!item.gameId) return null;
    let gameId = item.gameId;
    if (item.scope === "release") {
      const release = await tx.release.findUnique({
        where: { id: item.targetId },
        select: { gameId: true },
      });
      if (release) gameId = release.gameId;
    }
    const seen = new Set<string>();
    while (!seen.has(gameId)) {
      seen.add(gameId);
      const alias = await tx.game.findUnique({
        where: { id: gameId },
        select: { catalogKey: true },
      });
      if (!alias?.catalogKey?.startsWith("merged:")) break;
      const target = alias.catalogKey.split(":")[1];
      if (!target) break;
      gameId = target;
    }
    const game = await tx.game.findUnique({
      where: { id: gameId },
      include: {
        platform: true,
        sources: true,
        releases: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          include: { roms: { include: { rom: true }, orderBy: [{ sortOrder: "asc" }, { romId: "asc" }] } },
        },
      },
    });
    if (!game) return null;
    const allRoms = new Map<string, Rom>();
    for (const release of game.releases) {
      for (const link of release.roms) allRoms.set(link.rom.id, link.rom);
    }
    let roms = [...allRoms.values()];
    const titles = [game.title];
    if (item.scope === "release") {
      const release = game.releases.find((r) => r.id === item.targetId);
      if (!release) return null;
      roms = release.roms.map((r) => r.rom);
      if (release.title) titles.push(release.title);
    } else if (item.scope === "rom") {
      const rom = allRoms.get(item.targetId);
      if (!rom) return null;
      roms = [rom];
    } else {
      for (const release of game.releases) {
        if (release.title && !titles.includes(release.title)) titles.push(release.title);
      }
    }
    const context: MappingContext = {
      gameId: game.id,
      scope: item.scope,
      ...(item.scope === "release" ? { releaseId: item.targetId } : {}),
      ...(item.scope === "rom" ? { romId: item.targetId } : {}),
      releases: game.releases.map((release) => ({
        id: release.id,
        title: release.title,
        region: release.region,
        variantType: release.variantType,
        language: release.language,
        revision: release.revision,
        userEditedFields: release.userEditedFields,
        romIds: release.roms.map((r) => r.romId),
      })),
      roms: [...allRoms.values()].map((rom) => ({
        id: rom.id,
        crc32: rom.crc32,
        md5: rom.md5,
        sha1: rom.sha1,
      })),
    };
    return { game, context, roms, titles };
  }

  private async processItem(job: ScrapeJob, item: ScrapeItem, source: ScrapeSourceId): Promise<void> {
    const target = await this.loadTarget(this.prisma, item);
    if (!target) {
      await this.prisma.scrapeItem.update({
        where: { id: item.id },
        data: { status: "skipped", result: json({ error: "刮削目标不存在或没有关联游戏" }) },
      });
      await this.log(job.id, "warn", `${item.targetId}：刮削目标不存在或没有关联游戏`);
      return;
    }
    const { game } = target;
    const platformCode = game.platform.code;
    const adapter = this.registry.adapter(source);
    const saved = game.sources.find((s) => s.source === source);
    let sourceId: string | null = null;
    let matchedBy = "";

    const ambiguous = async (candidates: ScrapeCandidate[]): Promise<void> => {
      await this.prisma.scrapeItem.update({
        where: { id: item.id },
        data: {
          status: "awaiting-confirmation",
          candidates: json(this.registry.redactor.json(candidates)),
          result: Prisma.DbNull,
        },
      });
      await this.log(job.id, "warn", `${game.title}：有 ${candidates.length} 个候选，等待确认`);
    };

    if (item.confirmed && item.sourceId) {
      sourceId = item.sourceId;
      matchedBy = "confirmed";
    } else {
      const checksumMatches = new Map<string, ScrapeCandidate>();
      if (source === "screenscraper" || source === "regvault" || source === "hfsplay") {
        const candidates = target.roms
          .filter((rom) =>
            source === "hfsplay" ? Boolean(rom.md5) : Boolean(rom.sha1 || rom.md5 || rom.crc32),
          )
          .slice(0, 5);
        for (const rom of candidates) {
          const found = await adapter.fetchSearch({
            query: game.title,
            platformCode,
            checksumOnly: true,
            checksums: {
              crc32: rom.crc32,
              md5: rom.md5,
              sha1: rom.sha1,
              fileName: rom.fileName,
              size: Number(rom.size),
            },
          });
          for (const candidate of found) {
            if (candidate.matchedBy === "checksum" && samePlatform(candidate.platformCode, platformCode)) {
              checksumMatches.set(candidate.sourceId, candidate);
            }
          }
          if (checksumMatches.size > 0) break;
        }
      }
      const matches = [...checksumMatches.values()];
      if (matches.length === 1) {
        sourceId = matches[0]!.sourceId;
        matchedBy = "checksum";
      } else if (matches.length > 1) {
        const preferred = saved && matches.find((m) => m.sourceId === saved.sourceId);
        if (preferred) {
          sourceId = preferred.sourceId;
          matchedBy = "checksum";
        } else {
          await ambiguous(matches);
          return;
        }
      }

      if (!sourceId && saved) {
        sourceId = saved.sourceId;
        matchedBy = "saved";
      }

      if (!sourceId) {
        const found = await adapter.fetchSearch({ query: game.title, platformCode });
        const decision = chooseCandidate(found, target.titles, platformCode);
        if (decision.kind === "matched") {
          sourceId = decision.candidate.sourceId;
          matchedBy = "title";
        } else if (decision.kind === "ambiguous") {
          await ambiguous(decision.candidates);
          return;
        }
      }
    }

    if (!sourceId) {
      await this.recordNotFound(job, item, target, source);
      return;
    }

    let detail: ScrapeDetail;
    let mediaList: Awaited<ReturnType<typeof adapter.listMedia>>;
    try {
      detail = await adapter.fetchGameDetail(sourceId, platformCode);
      mediaList = await adapter.listMedia(sourceId, platformCode);
    } catch (error) {
      if (
        matchedBy === "saved" &&
        error instanceof ScrapeError &&
        error.kind === "not-found"
      ) {
        const found = await adapter.fetchSearch({ query: game.title, platformCode });
        const decision = chooseCandidate(found, target.titles, platformCode);
        if (decision.kind === "ambiguous") {
          await ambiguous(decision.candidates);
          return;
        }
        if (decision.kind === "none") {
          await this.recordNotFound(job, item, target, source);
          return;
        }
        sourceId = decision.candidate.sourceId;
        matchedBy = "title";
        detail = await adapter.fetchGameDetail(sourceId, platformCode);
        mediaList = await adapter.listMedia(sourceId, platformCode);
      } else {
        throw error;
      }
    }

    const resolvedId = sourceId;
    // 在事务外检查已保存文件是否仍存在。
    const existingBefore = await this.relatedMedia(this.prisma, target.context, source);
    const lostFiles = new Set<string>();
    for (const media of existingBefore) {
      if (media.status === "stored" && (!media.storageKey || !(await this.storage.exists(media.storageKey)))) {
        lostFiles.add(media.id);
      }
    }

    const pending = await this.prisma.write(async (tx) => {
      const current = await this.loadTarget(tx, item);
      if (!current) {
        await tx.scrapeItem.update({
          where: { id: item.id },
          data: { status: "skipped", result: json({ error: "刮削目标已被删除" }) },
        });
        return [];
      }
      const conflict = await tx.gameSource.findUnique({
        where: { source_sourceId: { source, sourceId: resolvedId } },
      });
      if (conflict && conflict.gameId !== current.game.id) {
        throw new ApiError(409, "SCRAPE_SOURCE_CONFLICT", "这个来源条目已经关联到另一个游戏");
      }

      const { rawPayload, ...normalized } = detail;
      const raw = this.registry.redactor.json(rawPayload);
      const rawValue = raw === null ? Prisma.JsonNull : json(raw);
      await tx.gameSource.upsert({
        where: { gameId_source: { gameId: current.game.id, source } },
        create: {
          gameId: current.game.id,
          source,
          sourceId: resolvedId,
          rawPayload: rawValue,
          normalized: json(normalized),
          fetchedAt: new Date(),
        },
        update: {
          sourceId: resolvedId,
          rawPayload: rawValue,
          normalized: json(normalized),
          fetchedAt: new Date(),
        },
      });

      const gameFields = fillGame(current.game, detail);
      if (Object.keys(gameFields).length > 0) {
        await tx.game.update({ where: { id: current.game.id }, data: gameFields });
      }
      const releaseFields: Record<string, string[]> = {};
      for (const release of current.context.releases) {
        if (item.scope === "release" && release.id !== item.targetId) continue;
        if (item.scope === "rom" && !release.romIds.includes(item.targetId)) continue;
        const fields = fillRelease(release, detail);
        if (Object.keys(fields).length > 0) {
          await tx.release.update({ where: { id: release.id }, data: fields });
          releaseFields[release.id] = Object.keys(fields);
        }
      }

      const assignment = assignMedia(mediaList.media, current.context, source);
      for (const region of assignment.missingReleases) {
        await this.log(job.id, "warn", `${current.game.title}：缺少对应发行（${region}）`, tx);
      }
      for (const type of mediaList.unknownTypes) {
        await this.log(
          job.id,
          "error",
          `${current.game.title}：忽略未知媒体类型 ${type}`,
          tx,
        );
      }

      const existing = await this.relatedMedia(tx, current.context, source);
      const byKey = new Map(
        existing.map((media) => [mediaKey(ownerOf(media), media.mediaType, media.region, media.source), media]),
      );
      const download: string[] = [];
      let skipped = 0;

      for (const media of assignment.assigned) {
        const key = mediaKey(media.owner, media.mediaType, media.region, source);
        const old = byKey.get(key);
        const url = this.registry.redactor.url(media.url);
        if (!old) {
          const created = await tx.mediaAsset.create({
            data: {
              ...media.owner,
              mediaType: media.mediaType,
              region: media.region,
              source,
              sourceUrl: url,
              status: "pending",
              scrapeJobId: job.id,
            },
          });
          download.push(created.id);
          byKey.set(key, created);
          continue;
        }
        if (old.status === "stored" && old.storageKey && !lostFiles.has(old.id)) {
          skipped++;
          continue;
        }
        if (old.status === "pending") {
          const ownerJob = old.scrapeJobId
            ? await tx.scrapeJob.findUnique({ where: { id: old.scrapeJobId } })
            : null;
          if (
            ownerJob &&
            (ACTIVE.includes(ownerJob.status) || ownerJob.status === "awaiting-confirmation")
          ) {
            skipped++;
            continue;
          }
        }
        const updated = await tx.mediaAsset.update({
          where: { id: old.id },
          data: {
            sourceUrl: url,
            status: "pending",
            error: null,
            scrapeJobId: job.id,
          },
        });
        download.push(updated.id);
        byKey.set(key, updated);
      }

      const assignedTypes = new Set<string>(assignment.assigned.map((m) => m.mediaType));
      const assignedKeys = new Set(
        assignment.assigned.map((m) => mediaKey(m.owner, m.mediaType, m.region, source)),
      );
      const missingTypes: string[] = [];

      // 通用缺失记录放在 Game 上，避免同一游戏的不同范围重复记录。
      for (const type of MEDIA_TYPES) {
        const sameType = [...byKey.values()].filter((m) => m.mediaType === type);
        const available = sameType.some(
          (m) =>
            m.status === "pending" ||
            (m.status === "stored" && Boolean(m.storageKey) && !lostFiles.has(m.id)),
        );
        if (assignedTypes.has(type) || available) {
          // 删除已被实际媒体取代的通用缺失占位记录。
          for (const media of sameType) {
            const key = mediaKey(ownerOf(media), media.mediaType, media.region, media.source);
            if (
              media.status === "missing" &&
              !media.sourceUrl &&
              !assignedKeys.has(key)
            ) {
              await tx.mediaAsset.delete({ where: { id: media.id } });
              byKey.delete(key);
            }
          }
          continue;
        }

        missingTypes.push(type);
        // 来源不再提供、且之前下载失败的媒体，标记为缺失。
        for (const media of sameType) {
          if (media.status === "failed" || (media.status === "stored" && lostFiles.has(media.id))) {
            await tx.mediaAsset.update({
              where: { id: media.id },
              data: {
                status: "missing",
                error: "来源未提供该媒体",
                scrapeJobId: job.id,
              },
            });
          }
        }
        if (sameType.length === 0) {
          const created = await tx.mediaAsset.create({
            data: {
              gameId: current.game.id,
              mediaType: type,
              region: null,
              source,
              status: "missing",
              scrapeJobId: job.id,
            },
          });
          byKey.set(mediaKey(ownerOf(created), type, null, source), created);
        }
      }

      const localRegions = new Set(current.context.releases.map((r) => r.region));
      const unmatchedVariants = detail.variants.filter(
        (variant) => variant.region !== null && !localRegions.has(variant.region),
      );
      await tx.scrapeItem.update({
        where: { id: item.id },
        data: {
          status: "completed",
          sourceId: resolvedId,
          rawPayload: rawValue,
          result: json({
            matchedBy,
            gameFields: Object.keys(gameFields),
            releaseFields,
            downloaded: download.length,
            skipped,
            missingTypes,
            missingReleases: assignment.missingReleases,
            unmatchedVariants,
            unknownMediaTypes: mediaList.unknownTypes,
          }),
        },
      });
      await this.log(
        job.id,
        "info",
        `${current.game.title}：匹配完成（${matchedBy}），新增待下载媒体 ${download.length} 个，跳过 ${skipped} 个，缺失类型 ${missingTypes.length} 个`,
        tx,
      );
      return download;
    });

    await this.dispatchMedia(pending);
  }

  private async relatedMedia(
    tx: Tx | PrismaService,
    context: MappingContext,
    source: ScrapeSourceId,
  ): Promise<MediaAsset[]> {
    return tx.mediaAsset.findMany({
      where: {
        source,
        OR: [
          { gameId: context.gameId },
          { releaseId: { in: context.releases.map((r) => r.id) } },
          { romId: { in: context.roms.map((r) => r.id) } },
        ],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  }

  private async recordNotFound(
    job: ScrapeJob,
    item: ScrapeItem,
    target: LoadedTarget,
    source: ScrapeSourceId,
  ): Promise<void> {
    await this.prisma.write(async (tx) => {
      const game = await tx.game.findUnique({ where: { id: target.game.id } });
      if (game) {
        const existing = await this.relatedMedia(tx, target.context, source);
        for (const type of MEDIA_TYPES) {
          if (!existing.some((m) => m.mediaType === type)) {
            await tx.mediaAsset.create({
              data: {
                gameId: game.id,
                mediaType: type,
                region: null,
                source,
                status: "missing",
                scrapeJobId: job.id,
              },
            });
          }
        }
      }
      await tx.scrapeItem.update({
        where: { id: item.id },
        data: { status: "not-found", result: json({ error: "没有找到匹配的游戏" }) },
      });
      await this.log(job.id, "warn", `${target.game.title}：没有找到匹配的游戏`, tx);
    });
  }

  async finalize(jobId: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const job = await tx.scrapeJob.findUnique({ where: { id: jobId } });
      if (!job || !job.initialized) return;
      const items = await tx.scrapeItem.groupBy({
        by: ["status"],
        where: { jobId },
        _count: { _all: true },
      });
      const count = (status: string): number =>
        items.find((i) => i.status === status)?._count._all ?? 0;
      const total = items.reduce((sum, i) => sum + i._count._all, 0);
      const pendingItems = count("pending");
      await tx.scrapeJob.update({
        where: { id: jobId },
        data: { progressDone: total - pendingItems, progressTotal: total },
      });
      if (pendingItems > 0) return;
      const pendingMedia = await tx.mediaAsset.count({
        where: { scrapeJobId: jobId, status: "pending" },
      });
      if (pendingMedia > 0) return;

      const failedMedia = await tx.mediaAsset.count({
        where: { scrapeJobId: jobId, status: "failed" },
      });
      let status: string;
      if (count("awaiting-confirmation") > 0) status = "awaiting-confirmation";
      else if (total > 0 && count("failed") === total) status = "failed";
      else if (count("failed") > 0 || failedMedia > 0) status = "completed-with-errors";
      else status = "completed";

      if (job.status === status) return;
      await tx.scrapeJob.update({
        where: { id: jobId },
        data: {
          status,
          resumeAt: null,
          finishedAt: status === "awaiting-confirmation" ? null : new Date(),
        },
      });
      await this.log(jobId, "info", `刮削任务状态：${status}`, tx);
    });
  }

  private async handleMedia(queueJob: Job<ScrapeQueueData>, token?: string): Promise<void> {
    const mediaId = queueJob.data.mediaId;
    if (!mediaId) return;
    const media = await this.prisma.mediaAsset.findUnique({ where: { id: mediaId } });
    if (!media) {
      await this.finalize(queueJob.data.jobId);
      return;
    }
    if (media.status !== "pending") {
      if (media.scrapeJobId) await this.finalize(media.scrapeJobId);
      return;
    }
    if (this.activeMedia.has(mediaId)) return;
    this.activeMedia.add(mediaId);
    try {
      const source = queueJob.data.source;
      await this.restorePause(source);
      const limiter = this.registry.limiter(source);
      if (limiter.pausedUntil > Date.now()) {
        await this.delay(queueJob, token, limiter.pausedUntil);
      }
      try {
        await this.mediaFetch.download(mediaId);
      } catch (error) {
        const message = this.registry.message(error);
        const jobId = media.scrapeJobId;
        if (isLimited(error)) {
          const until = error.retryAt ?? Date.now() + this.backoff(1);
          if (jobId) {
            await this.log(jobId, "warn", `媒体 ${mediaId}：${message}；稍后继续`);
          }
          await this.delay(queueJob, token, until);
        }
        const attempts = (queueJob.data.attempts ?? 0) + 1;
        const notFoundMedia = error instanceof ScrapeError && error.kind === "not-found";
        const retryable =
          !notFoundMedia &&
          (!(error instanceof ScrapeError) || error.kind === "transient") &&
          attempts < this.registry.config.maxAttempts;
        if (retryable) {
          await queueJob.updateData({ ...queueJob.data, attempts });
          await this.prisma.mediaAsset.updateMany({
            where: { id: mediaId, status: "pending" },
            data: { error: message },
          });
          if (jobId) {
            await this.log(jobId, "warn", `媒体 ${mediaId}：${message}；将进行第 ${attempts + 1} 次尝试`);
          }
          await this.delay(queueJob, token, Date.now() + this.backoff(attempts));
        }
        await this.prisma.mediaAsset.updateMany({
          where: { id: mediaId, status: "pending" },
          data: { status: notFoundMedia ? "missing" : "failed", error: message },
        });
        if (jobId) {
          await this.log(
            jobId,
            notFoundMedia ? "warn" : "error",
            `媒体 ${mediaId}（${media.mediaType}）：${message}`,
          );
        }
      }
    } finally {
      this.activeMedia.delete(mediaId);
    }
    const latest = await this.prisma.mediaAsset.findUnique({ where: { id: mediaId } });
    if (latest?.scrapeJobId) await this.finalize(latest.scrapeJobId);
    else await this.finalize(queueJob.data.jobId);
  }

  async confirm(jobId: string, itemId: string, sourceId: string): Promise<ScrapeItem> {
    const job = await this.prisma.scrapeJob.findUnique({ where: { id: jobId } });
    if (!job) throw notFound("SCRAPE_JOB", jobId);
    if (!isScrapeSourceId(job.source)) throw notFound("SCRAPE_SOURCE", job.source);
    const source = job.source;
    await this.registry.require(source);

    const item = await this.prisma.write(async (tx) => {
      const current = await tx.scrapeItem.findFirst({ where: { id: itemId, jobId } });
      if (!current) throw notFound("SCRAPE_ITEM", itemId);
      if (current.status !== "awaiting-confirmation") {
        throw new ApiError(409, "SCRAPE_ITEM_STATE", "这个条目当前不需要确认");
      }
      const candidates = Array.isArray(current.candidates)
        ? (current.candidates as unknown as ScrapeCandidate[])
        : [];
      if (!candidates.some((candidate) => candidate.sourceId === sourceId)) {
        throw new ApiError(422, "SCRAPE_CANDIDATE_INVALID", "请选择候选列表中的条目");
      }
      if (!current.gameId) throw notFound("GAME");
      const conflict = await tx.gameSource.findUnique({
        where: { source_sourceId: { source, sourceId } },
      });
      if (conflict && conflict.gameId !== current.gameId) {
        throw new ApiError(409, "SCRAPE_SOURCE_CONFLICT", "这个来源条目已经关联到另一个游戏");
      }
      const existing = await tx.gameSource.findUnique({
        where: { gameId_source: { gameId: current.gameId, source } },
      });
      if (existing && existing.sourceId !== sourceId) {
        await tx.gameSource.update({
          where: { id: existing.id },
          data: {
            sourceId,
            rawPayload: Prisma.DbNull,
            normalized: Prisma.DbNull,
            fetchedAt: null,
          },
        });
      } else if (!existing) {
        await tx.gameSource.create({
          data: { gameId: current.gameId, source, sourceId },
        });
      }
      const updated = await tx.scrapeItem.update({
        where: { id: itemId },
        data: { status: "pending", sourceId, confirmed: true, result: Prisma.DbNull },
      });
      await tx.scrapeJob.update({
        where: { id: jobId },
        data: { status: "queued", finishedAt: null, resumeAt: null },
      });
      await this.log(jobId, "info", `${current.targetId}：已确认来源条目 ${sourceId}`, tx);
      return updated;
    });
    await this.requeueOrKeep(jobId);
    return item;
  }

  async retry(jobId: string): Promise<ScrapeJob> {
    const job = await this.prisma.scrapeJob.findUnique({ where: { id: jobId } });
    if (!job) throw notFound("SCRAPE_JOB", jobId);
    if (!isScrapeSourceId(job.source)) throw notFound("SCRAPE_SOURCE", job.source);
    await this.registry.require(job.source);
    const mediaIds = await this.prisma.write(async (tx) => {
      const current = await tx.scrapeJob.findUniqueOrThrow({ where: { id: jobId } });
      if (ACTIVE.includes(current.status)) {
        throw new ApiError(409, "SCRAPE_JOB_ACTIVE", "这个刮削任务仍在执行");
      }
      const failedItems = await tx.scrapeItem.updateMany({
        where: { jobId, status: "failed" },
        data: { status: "pending", result: Prisma.DbNull },
      });
      const media = await tx.mediaAsset.findMany({
        where: { scrapeJobId: jobId, status: "failed", sourceUrl: { not: null } },
      });
      if (failedItems.count === 0 && media.length === 0 && current.initialized) {
        throw new ApiError(409, "SCRAPE_NOTHING_TO_RETRY", "这个任务没有可重试的失败内容");
      }
      await tx.mediaAsset.updateMany({
        where: { id: { in: media.map((m) => m.id) } },
        data: { status: "pending", error: null },
      });
      await tx.scrapeJob.update({
        where: { id: jobId },
        data: { status: "queued", finishedAt: null, resumeAt: null },
      });
      await this.log(jobId, "info", "手动重试失败内容", tx);
      return media.map((m) => m.id);
    });
    await this.dispatchMedia(mediaIds);
    await this.requeueOrKeep(jobId);
    return this.prisma.scrapeJob.findUniqueOrThrow({ where: { id: jobId } });
  }

  private async requeueOrKeep(jobId: string): Promise<void> {
    const job = await this.prisma.scrapeJob.findUniqueOrThrow({ where: { id: jobId } });
    try {
      await this.enqueueJob(job);
    } catch {
      await this.log(jobId, "warn", "任务暂时无法入队，稍后自动恢复");
    }
  }

  async importLaunchBox(force: boolean): Promise<typeof this.launchboxImport> {
    if (!this.registry.config.launchbox.archiveUrl) {
      throw new ApiError(409, "SOURCE_NOT_CONFIGURED", "LaunchBox 尚未配置");
    }
    if (this.launchboxImport.status === "queued" || this.launchboxImport.status === "running") {
      return this.launchboxImport;
    }
    this.launchboxImport = {
      status: "queued",
      error: null,
      startedAt: new Date(),
      finishedAt: null,
    };
    try {
      await this.redis.ping();
      await this.redis.add(
        "scrape.launchbox",
        "launchbox-import",
        {
          jobId: "",
          source: "launchbox",
          scope: "library",
          ids: [],
          mode: "fill-gaps",
          force,
          attempts: 0,
        },
        { attempts: this.registry.config.maxAttempts },
      );
    } catch {
      this.launchboxImport = {
        ...this.launchboxImport,
        status: "failed",
        error: "任务队列暂时不可用",
        finishedAt: new Date(),
      };
      throw new ApiError(503, "QUEUE_UNAVAILABLE", "任务队列暂时不可用");
    }
    return this.launchboxImport;
  }

  private async handleLaunchBox(job: Job<ScrapeQueueData>, token?: string): Promise<void> {
    this.launchboxImport = { ...this.launchboxImport, status: "running", error: null };
    try {
      await this.registry.launchbox.importArchive(Boolean(job.data.force));
      this.launchboxImport = {
        ...this.launchboxImport,
        status: "completed",
        finishedAt: new Date(),
      };
    } catch (error) {
      const attempts = (job.data.attempts ?? 0) + 1;
      const message = this.registry.message(error);
      if (
        isLimited(error) ||
        ((!(error instanceof ScrapeError) || error.kind === "transient") &&
          attempts < this.registry.config.maxAttempts)
      ) {
        await job.updateData({
          ...job.data,
          attempts: isLimited(error) ? (job.data.attempts ?? 0) : attempts,
        });
        this.launchboxImport = { ...this.launchboxImport, status: "queued", error: message };
        await this.delay(
          job,
          token,
          isLimited(error) && error.retryAt ? error.retryAt : Date.now() + this.backoff(attempts),
        );
      }
      this.launchboxImport = {
        ...this.launchboxImport,
        status: "failed",
        error: message,
        finishedAt: new Date(),
      };
      this.logger.warn(`LaunchBox 导入失败：${message}`);
      throw new UnrecoverableError(message);
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      await this.runSchedules();
      if (Date.now() - this.lastRecovery >= 30_000) {
        this.lastRecovery = Date.now();
        await this.recover();
      }
    } catch (error) {
      this.logger.warn(`刮削定时检查失败：${this.registry.message(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  async runSchedules(now = new Date()): Promise<void> {
    const due = await this.prisma.scrapeSchedule.findMany({
      where: { enabled: true, nextRunAt: { lte: now } },
      orderBy: { nextRunAt: "asc" },
      take: 100,
    });
    for (const schedule of due) {
      let next: Date;
      try {
        next = nextCron(schedule.cron, schedule.timezone, now);
      } catch {
        await this.prisma.scrapeSchedule.update({
          where: { id: schedule.id },
          data: { enabled: false, nextRunAt: null },
        });
        continue;
      }
      const claimed = await this.prisma.scrapeSchedule.updateMany({
        where: { id: schedule.id, enabled: true, nextRunAt: schedule.nextRunAt },
        data: { nextRunAt: next, lastRunAt: now },
      });
      if (claimed.count === 0) continue;
      try {
        await this.runSchedule(schedule.id);
      } catch (error) {
        this.logger.warn(`定时刮削 ${schedule.id} 未能启动：${this.registry.message(error)}`);
      }
    }
  }

  async runSchedule(scheduleId: string): Promise<ScrapeJob> {
    const schedule = await this.prisma.scrapeSchedule.findUnique({ where: { id: scheduleId } });
    if (!schedule) throw notFound("SCRAPE_SCHEDULE", scheduleId);
    if (
      !isScrapeSourceId(schedule.source) ||
      !(SCRAPE_SCOPES as readonly string[]).includes(schedule.scope)
    ) {
      throw new ApiError(422, "SCRAPE_SCOPE_INVALID", "定时任务的来源或范围无效");
    }
    const active = await this.prisma.scrapeJob.findFirst({
      where: { scheduleId, status: { in: ACTIVE } },
    });
    if (active) {
      throw new ApiError(409, "SCRAPE_JOB_ACTIVE", "这个定时计划的上一次任务仍在执行", {
        jobId: active.id,
      });
    }
    return this.createJob(
      {
        source: schedule.source,
        scope: schedule.scope as ScrapeScope,
        ids: schedule.targetIds,
        mode: "fill-gaps",
      },
      schedule.id,
    );
  }

  /** 恢复数据库中仍待处理、但 Redis 中已丢失的任务。 */
  private async recover(): Promise<void> {
    const jobs = await this.prisma.scrapeJob.findMany({
      where: {
        status: { in: [...ACTIVE, "awaiting-confirmation"] },
        updatedAt: { lt: new Date(Date.now() - 30_000) },
      },
      orderBy: { createdAt: "asc" },
      take: 200,
    });
    const pendingMedia = await this.prisma.mediaAsset.findMany({
      where: {
        status: "pending",
        scrapeJobId: { not: null },
        updatedAt: { lt: new Date(Date.now() - 30_000) },
      },
      take: 1000,
    });
    if (jobs.length === 0 && pendingMedia.length === 0) return;
    await this.redis.ping();

    const queuedJobs = new Set<string>();
    for (const source of new Set(jobs.map((j) => j.source))) {
      const entries = await this.redis.queue(`scrape.${source}`).getJobs([...QUEUE_STATES], 0, -1);
      for (const entry of entries) {
        if (entry?.data?.jobId) queuedJobs.add(entry.data.jobId);
      }
    }
    const queuedMedia = new Set<string>();
    if (pendingMedia.length > 0) {
      const entries = await this.redis.queue("media.fetch").getJobs([...QUEUE_STATES], 0, -1);
      for (const entry of entries) {
        if (entry?.data?.mediaId) queuedMedia.add(entry.data.mediaId);
      }
    }

    for (const media of pendingMedia) {
      if (!queuedMedia.has(media.id) && !this.activeMedia.has(media.id)) {
        await this.enqueueMedia(media);
      }
    }
    for (const job of jobs) {
      if (this.activeJobs.has(job.id) || queuedJobs.has(job.id)) continue;
      const pending = await this.prisma.scrapeItem.count({
        where: { jobId: job.id, status: "pending" },
      });
      if (!job.initialized || pending > 0) {
        await this.enqueueJob(job);
      } else {
        await this.finalize(job.id);
      }
    }
  }
}

function isLimited(error: unknown): error is ScrapeError {
  return error instanceof ScrapeError && (error.kind === "rate-limit" || error.kind === "quota");
}

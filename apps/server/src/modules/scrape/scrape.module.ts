import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import {
  SCRAPE_SOURCES,
  type Paginated,
  type ScrapeCandidate,
} from "@emucapsule/shared";
import type { Prisma, ScrapeJob, ScrapeLog, ScrapeSchedule } from "@prisma/client";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import {
  contains,
  id,
  listQuery,
  paginated,
  parse,
  parsePatch,
  requiredText,
  search,
  slice,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService } from "../../prisma/prisma.service";
import { ScrapeError } from "./adapters/common";
import { MediaFetchService } from "./media-fetch.service";
import { ScrapeRegistry, SOURCE_LABELS } from "./scrape-registry";
import { nextCron, SCRAPE_SCOPES, ScrapeService } from "./scrape.service";

const MODES = ["fill-gaps"] as const;
const sourceSchema = vocabulary("source", SCRAPE_SOURCES, "SOURCE_UNKNOWN");
const scopeSchema = vocabulary("scope", SCRAPE_SCOPES);

const jobSchema = z
  .object({
    source: sourceSchema,
    scope: scopeSchema,
    ids: z.array(id).max(1000),
    mode: vocabulary("mode", MODES).default("fill-gaps"),
  })
  .strict();

const searchSchema = z
  .object({
    source: sourceSchema,
    query: requiredText,
    platformId: id.optional(),
  })
  .strict();

const scheduleSchema = z
  .object({
    source: sourceSchema,
    scope: scopeSchema,
    ids: z.array(id).max(1000),
    cron: z.string().trim().min(1).max(100),
    timezone: z.string().trim().min(1).max(100).default("Asia/Shanghai"),
    enabled: z.boolean().default(true),
  })
  .strict();

const schedulePatchSchema = z
  .object({
    source: sourceSchema.optional(),
    scope: scopeSchema.optional(),
    ids: z.array(id).max(1000).optional(),
    cron: z.string().trim().min(1).max(100).optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

const dateFilter = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .optional();

function summary(job: ScrapeJob): {
  id: string;
  status: string;
  source: string;
  scope: string;
  mode: string;
  createdAt: Date;
} {
  return {
    id: job.id,
    status: job.status,
    source: job.source,
    scope: job.scope,
    mode: job.mode,
    createdAt: job.createdAt,
  };
}

function scheduleView(schedule: ScrapeSchedule): Record<string, unknown> {
  const { targetIds, ...rest } = schedule;
  return { ...rest, ids: targetIds };
}

@Controller("scrape")
export class ScrapeController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ScrapeRegistry,
    private readonly scrape: ScrapeService,
  ) {}

  @Get("sources")
  async sources(@Query() query: QueryParams): Promise<
    Paginated<{
      id: string;
      label: string;
      configured: boolean;
      note: string | null;
    }>
  > {
    const { filters, page } = listQuery(query, { q: search });
    const rows = await this.prisma.scrapeSource.findMany();
    const data = await Promise.all(
      SCRAPE_SOURCES.map(async (source) => {
        const configured = await this.registry.adapter(source).isConfigured();
        const row = rows.find((r) => r.id === source);
        const pausedUntil = this.registry.limiter(source).pausedUntil;
        let note =
          row?.note === "来源尚未接通" ||
          row?.note === "M1 只登记来源。密钥与接通状态由环境变量决定。"
            ? null
            : row?.note ?? null;
        if (!configured) {
          note = source === "launchbox" ? "LaunchBox 索引尚未导入" : "来源尚未配置";
        } else if (pausedUntil > Date.now()) {
          note = `来源暂停至 ${new Date(pausedUntil).toISOString()}`;
        }
        return {
          id: source,
          label: row?.label ?? SOURCE_LABELS[source],
          configured,
          note,
        };
      }),
    );
    return slice(
      data.filter(
        (source) =>
          !filters.q ||
          source.id.toLowerCase().includes(filters.q.toLowerCase()) ||
          source.label.toLowerCase().includes(filters.q.toLowerCase()),
      ),
      page,
    );
  }

  @Post("search")
  @HttpCode(200)
  async search(@Body() body: unknown): Promise<{ data: ScrapeCandidate[] }> {
    const input = parse(searchSchema, body);
    const adapter = await this.registry.require(input.source);
    let platformCode: string | undefined;
    if (input.platformId) {
      const platform = await this.prisma.platform.findUnique({
        where: { id: input.platformId },
      });
      if (!platform) throw notFound("PLATFORM", input.platformId);
      platformCode = platform.code;
    }
    try {
      const data = await adapter.fetchSearch({
        query: input.query,
        ...(platformCode ? { platformCode } : {}),
      });
      return {
        data: this.registry.redactor.json(data) as unknown as ScrapeCandidate[],
      };
    } catch (error) {
      if (error instanceof ScrapeError) {
        const limited = error.kind === "rate-limit" || error.kind === "quota";
        throw new ApiError(
          limited ? 429 : error.kind === "disabled" ? 409 : 502,
          limited
            ? "SOURCE_RATE_LIMITED"
            : error.kind === "disabled"
              ? "SOURCE_NOT_CONFIGURED"
              : "SOURCE_REQUEST_FAILED",
          this.registry.message(error),
          {
            source: input.source,
            ...(error.retryAt ? { retryAt: new Date(error.retryAt).toISOString() } : {}),
          },
        );
      }
      throw error;
    }
  }

  @Post("launchbox/import")
  @HttpCode(202)
  importLaunchBox(@Body() body: unknown): Promise<ScrapeService["launchboxImport"]> {
    const input = parse(
      z.object({ force: z.boolean().default(false) }).strict(),
      body,
    );
    return this.scrape.importLaunchBox(input.force);
  }

  @Get("launchbox")
  async launchbox(): Promise<Record<string, unknown>> {
    return {
      configured: await this.registry.launchbox.isConfigured(),
      index: await this.registry.launchboxStore.state(),
      import: this.scrape.launchboxImport,
    };
  }

  @Post("jobs")
  async create(@Body() body: unknown): Promise<ReturnType<typeof summary>> {
    const input = parse(jobSchema, body);
    return summary(await this.scrape.createJob(input));
  }

  @Get("jobs")
  async jobs(
    @Query() query: QueryParams,
  ): Promise<Paginated<ReturnType<typeof summary>>> {
    const { filters, page } = listQuery(query, {
      status: z.string().min(1).max(100).optional(),
      source: sourceSchema.optional(),
      scope: scopeSchema.optional(),
      scheduleId: id.optional(),
      q: search,
    });
    const where: Prisma.ScrapeJobWhereInput = {
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.source ? { source: filters.source } : {}),
      ...(filters.scope ? { scope: filters.scope } : {}),
      ...(filters.scheduleId ? { scheduleId: filters.scheduleId } : {}),
      ...(filters.q
        ? {
            OR: [
              { id: contains(filters.q) },
              { source: contains(filters.q) },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.scrapeJob.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.scrapeJob.count({ where }),
    ]);
    return paginated(rows.map(summary), total, page);
  }

  @Get("jobs/:id")
  async job(@Param("id") jobId: string): Promise<Record<string, unknown>> {
    const job = await this.prisma.scrapeJob.findUnique({
      where: { id: jobId },
      include: {
        logs: {
          where: { level: "error" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 100,
        },
      },
    });
    if (!job) throw notFound("SCRAPE_JOB", jobId);
    const media = await this.prisma.mediaAsset.groupBy({
      by: ["status"],
      where: { scrapeJobId: jobId },
      _count: { _all: true },
    });
    return {
      ...summary(job),
      ids: job.targetIds,
      progress: { done: job.progressDone, total: job.progressTotal },
      errors: job.logs.map((log) => log.message),
      attempts: job.attempts,
      scheduleId: job.scheduleId,
      resumeAt: job.resumeAt,
      finishedAt: job.finishedAt,
      media: Object.fromEntries(
        ["pending", "stored", "missing", "failed"].map((status) => [
          status,
          media.find((m) => m.status === status)?._count._all ?? 0,
        ]),
      ),
    };
  }

  @Get("jobs/:id/items")
  async items(
    @Param("id") jobId: string,
    @Query() query: QueryParams,
  ): Promise<Paginated<Record<string, unknown>>> {
    await this.requireJob(jobId);
    const { filters, page } = listQuery(query, {
      status: z.string().min(1).max(100).optional(),
      gameId: id.optional(),
    });
    const where: Prisma.ScrapeItemWhereInput = {
      jobId,
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.gameId ? { gameId: filters.gameId } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.scrapeItem.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
        select: {
          id: true,
          jobId: true,
          scope: true,
          targetId: true,
          gameId: true,
          status: true,
          sourceId: true,
          confirmed: true,
          candidates: true,
          result: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.scrapeItem.count({ where }),
    ]);
    return paginated(rows, total, page);
  }

  @Get("jobs/:id/items/:itemId")
  async item(
    @Param("id") jobId: string,
    @Param("itemId") itemId: string,
  ): Promise<Record<string, unknown>> {
    const item = await this.prisma.scrapeItem.findFirst({
      where: { id: itemId, jobId },
    });
    if (!item) throw notFound("SCRAPE_ITEM", itemId);
    const source =
      item.gameId && item.sourceId
        ? await this.prisma.gameSource.findFirst({
            where: { gameId: item.gameId, sourceId: item.sourceId, source: (await this.requireJob(jobId)).source },
          })
        : null;
    return {
      ...item,
      normalized: source?.normalized ?? null,
    };
  }

  @Post("jobs/:id/items/:itemId/confirm")
  @HttpCode(200)
  confirm(
    @Param("id") jobId: string,
    @Param("itemId") itemId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    const input = parse(z.object({ sourceId: requiredText }).strict(), body);
    return this.scrape.confirm(jobId, itemId, input.sourceId);
  }

  @Post("jobs/:id/retry")
  @HttpCode(200)
  async retry(@Param("id") jobId: string): Promise<ReturnType<typeof summary>> {
    return summary(await this.scrape.retry(jobId));
  }

  @Get("jobs/:id/logs")
  async jobLogs(
    @Param("id") jobId: string,
    @Query() query: QueryParams,
  ): Promise<Paginated<ScrapeLog>> {
    await this.requireJob(jobId);
    return this.queryLogs(query, jobId);
  }

  @Get("logs")
  logs(@Query() query: QueryParams): Promise<Paginated<ScrapeLog>> {
    return this.queryLogs(query);
  }

  private async queryLogs(
    query: QueryParams,
    fixedJobId?: string,
  ): Promise<Paginated<ScrapeLog>> {
    const common = {
      level: vocabulary("level", ["info", "warn", "error"] as const).optional(),
      source: sourceSchema.optional(),
      from: dateFilter,
      to: dateFilter,
      order: z.enum(["asc", "desc"]).optional(),
      q: search,
    };
    const { filters, page } = fixedJobId
      ? listQuery(query, common)
      : listQuery(query, { ...common, jobId: id.optional() });
    const jobId =
      fixedJobId ??
      ("jobId" in filters && typeof filters.jobId === "string" ? filters.jobId : undefined);
    const where: Prisma.ScrapeLogWhereInput = {
      ...(jobId ? { jobId } : {}),
      ...(filters.level ? { level: filters.level } : {}),
      ...(filters.source ? { job: { source: filters.source } } : {}),
      ...(filters.q ? { message: contains(filters.q) } : {}),
      ...(filters.from || filters.to
        ? {
            createdAt: {
              ...(filters.from ? { gte: filters.from } : {}),
              ...(filters.to ? { lte: filters.to } : {}),
            },
          }
        : {}),
    };
    const order = filters.order ?? "desc";
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.scrapeLog.findMany({
        where,
        orderBy: [{ createdAt: order }, { id: order }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.scrapeLog.count({ where }),
    ]);
    return paginated(rows, total, page);
  }

  @Post("schedules")
  async createSchedule(@Body() body: unknown): Promise<Record<string, unknown>> {
    const input = parse(scheduleSchema, body);
    await this.registry.require(input.source);
    const nextRunAt = nextCron(input.cron, input.timezone);
    const schedule = await this.prisma.write(async (tx) => {
      const ids = await this.scrape.validateTargets(tx, {
        source: input.source,
        scope: input.scope,
        ids: input.ids,
        mode: "fill-gaps",
      });
      return tx.scrapeSchedule.create({
        data: {
          source: input.source,
          scope: input.scope,
          targetIds: ids,
          cron: input.cron,
          timezone: input.timezone,
          enabled: input.enabled,
          nextRunAt: input.enabled ? nextRunAt : null,
        },
      });
    });
    return scheduleView(schedule);
  }

  @Get("schedules")
  async schedules(@Query() query: QueryParams): Promise<Paginated<Record<string, unknown>>> {
    const { filters, page } = listQuery(query, {
      source: sourceSchema.optional(),
      scope: scopeSchema.optional(),
    });
    const where: Prisma.ScrapeScheduleWhereInput = {
      ...(filters.source ? { source: filters.source } : {}),
      ...(filters.scope ? { scope: filters.scope } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.scrapeSchedule.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.scrapeSchedule.count({ where }),
    ]);
    return paginated(rows.map(scheduleView), total, page);
  }

  @Get("schedules/:id")
  async schedule(@Param("id") scheduleId: string): Promise<Record<string, unknown>> {
    const schedule = await this.prisma.scrapeSchedule.findUnique({ where: { id: scheduleId } });
    if (!schedule) throw notFound("SCRAPE_SCHEDULE", scheduleId);
    return scheduleView(schedule);
  }

  @Patch("schedules/:id")
  async updateSchedule(
    @Param("id") scheduleId: string,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const input = parsePatch(schedulePatchSchema, body);
    const current = await this.prisma.scrapeSchedule.findUnique({ where: { id: scheduleId } });
    if (!current) throw notFound("SCRAPE_SCHEDULE", scheduleId);
    const merged = parse(scheduleSchema, {
      source: input.source ?? current.source,
      scope: input.scope ?? current.scope,
      ids: input.ids ?? current.targetIds,
      cron: input.cron ?? current.cron,
      timezone: input.timezone ?? current.timezone,
      enabled: input.enabled ?? current.enabled,
    });
    if (merged.enabled) await this.registry.require(merged.source);
    const nextRunAt = nextCron(merged.cron, merged.timezone);
    const updated = await this.prisma.write(async (tx) => {
      const ids = merged.enabled
        ? await this.scrape.validateTargets(tx, {
            source: merged.source,
            scope: merged.scope,
            ids: merged.ids,
            mode: "fill-gaps",
          })
        : [...new Set(merged.ids)];
      return tx.scrapeSchedule.update({
        where: { id: scheduleId },
        data: {
          source: merged.source,
          scope: merged.scope,
          targetIds: ids,
          cron: merged.cron,
          timezone: merged.timezone,
          enabled: merged.enabled,
          nextRunAt: merged.enabled ? nextRunAt : null,
        },
      });
    });
    return scheduleView(updated);
  }

  @Delete("schedules/:id")
  @HttpCode(204)
  async deleteSchedule(@Param("id") scheduleId: string): Promise<void> {
    const deleted = await this.prisma.scrapeSchedule.deleteMany({ where: { id: scheduleId } });
    if (deleted.count === 0) throw notFound("SCRAPE_SCHEDULE", scheduleId);
  }

  @Post("schedules/:id/run")
  async runSchedule(@Param("id") scheduleId: string): Promise<ReturnType<typeof summary>> {
    return summary(await this.scrape.runSchedule(scheduleId));
  }

  @Get("games/:id/sources")
  async gameSources(@Param("id") gameId: string): Promise<Record<string, unknown>> {
    const game = await this.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) throw notFound("GAME", gameId);
    const data = await this.prisma.gameSource.findMany({
      where: { gameId },
      orderBy: { source: "asc" },
    });
    return { data };
  }

  private async requireJob(jobId: string): Promise<ScrapeJob> {
    const job = await this.prisma.scrapeJob.findUnique({ where: { id: jobId } });
    if (!job) throw notFound("SCRAPE_JOB", jobId);
    return job;
  }
}

@Module({
  controllers: [ScrapeController],
  providers: [ScrapeRegistry, MediaFetchService, ScrapeService],
})
export class ScrapeModule {}

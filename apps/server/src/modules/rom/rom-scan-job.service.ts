import { randomUUID } from "node:crypto";
import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import type { RomScanJob, RomScanJobStatus } from "@emucapsule/shared";
import { ApiError, normalizeError, notFound } from "../../common/errors";
import { SettingsService } from "../settings/settings.module";
import {
  createRomScanState,
  RomScanImportService,
  type RomScanPlan,
  type RomScanState,
} from "./rom-scan-import.service";

const MAX_JOBS = 10;

interface JobRecord {
  id: string;
  plan: RomScanPlan;
  state: RomScanState;
  controller: AbortController;
  status: RomScanJobStatus;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  finished: Promise<void>;
}

/** 在进程内执行扫描任务。状态只保存在内存里。 */
@Injectable()
export class RomScanJobService implements OnModuleDestroy {
  private readonly logger = new Logger(RomScanJobService.name);
  /** 新的在前。 */
  private readonly jobs: JobRecord[] = [];
  private active: JobRecord | null = null;

  constructor(
    private readonly scanImport: RomScanImportService,
    private readonly settings: SettingsService,
  ) {}

  async start(platformId: string, extensions: readonly string[]): Promise<RomScanJob> {
    this.assertIdle();
    const plan = await this.scanImport.prepare(platformId, extensions);
    // 校验期间可能有另一个请求先创建了任务。
    this.assertIdle();
    const release = this.settings.holdLibraryForScan();

    const controller = new AbortController();
    const job: JobRecord = {
      id: randomUUID(),
      plan,
      state: createRomScanState(controller.signal),
      controller,
      status: "running",
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      finished: Promise.resolve(),
    };
    this.active = job;
    this.jobs.unshift(job);
    this.jobs.splice(MAX_JOBS);
    job.finished = this.run(job, release);
    return present(job);
  }

  list(): RomScanJob[] {
    return this.jobs.map(present);
  }

  get(id: string): RomScanJob {
    return present(this.find(id));
  }

  cancel(id: string): RomScanJob {
    const job = this.find(id);
    if (job.status === "running") {
      job.status = "cancelling";
      job.controller.abort();
    }
    return present(job);
  }

  /** 等待任务结束并返回最终状态。 */
  async settled(id: string): Promise<RomScanJob> {
    const job = this.find(id);
    await job.finished;
    return present(job);
  }

  async onModuleDestroy(): Promise<void> {
    const job = this.active;
    if (!job) return;
    this.cancel(job.id);
    await job.finished;
  }

  private async run(job: JobRecord, release: () => void): Promise<void> {
    let status: RomScanJobStatus;
    try {
      await this.scanImport.execute(job.plan, job.state);
      status = job.controller.signal.aborted ? "cancelled" : "completed";
    } catch (error) {
      status = "failed";
      job.error = normalizeError(error).body.error.message;
      this.logger.error(
        `扫描任务失败：${error instanceof Error ? `${error.name}: ${error.message}` : "未知错误"}`,
      );
    }
    job.state.progress.currentPath = null;
    job.state.progress.currentBytes = 0;
    job.state.progress.currentTotalBytes = 0;
    job.finishedAt = new Date().toISOString();
    job.status = status;
    this.active = null;
    release();
  }

  private assertIdle(): void {
    if (this.active) {
      throw new ApiError(409, "ROM_SCAN_JOB_ACTIVE", "已有扫描任务正在执行", {
        jobId: this.active.id,
      });
    }
  }

  private find(id: string): JobRecord {
    const job = this.jobs.find((item) => item.id === id);
    if (!job) throw notFound("ROM_SCAN_JOB", id);
    return job;
  }
}

function present(job: JobRecord): RomScanJob {
  const { result, progress, phase, createdRomIds } = job.state;
  const finished = job.finishedAt !== null;
  return {
    id: job.id,
    status: job.status,
    phase,
    platformId: job.plan.platformId,
    platformName: job.plan.platformName,
    extensions: [...job.plan.extensions],
    progress: { ...progress },
    counts: {
      scanned: result.scanned,
      created: result.created,
      fileNamesAdded: result.fileNamesAdded,
      filtered: result.filtered,
      skipped: result.skipped.length,
      failed: result.failed.length,
    },
    result: finished
      ? { ...result, skipped: [...result.skipped], failed: [...result.failed] }
      : null,
    createdRomIds: finished ? [...createdRomIds] : [],
    error: job.error,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

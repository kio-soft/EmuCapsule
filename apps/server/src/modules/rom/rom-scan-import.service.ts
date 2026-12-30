import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Injectable } from "@nestjs/common";
import {
  isArchiveExtension,
  matchesRomExtension,
  type RomScanImportResult,
  type RomScanPhase,
  type RomScanProgress,
} from "@emucapsule/shared";
import { ApiError, notFound } from "../../common/errors";
import { PrismaService } from "../../prisma/prisma.service";
import {
  checksumFile,
  collectPayloadFiles,
  detectArchive,
  type FileChecksums,
} from "../cloud-link/archive";
import { SettingsService } from "../settings/settings.module";
import { StorageService, type RomPathRecord } from "../storage/storage.service";

const SKIP_NAMES = new Set(["__MACOSX", ".DS_Store", "Thumbs.db"]);
const SCAN_EXTRACT_LIMIT = Number.MAX_SAFE_INTEGER;
const PATH_FLUSH_INTERVAL_MS = 2000;

interface ScanPayload {
  sourcePath: string;
  fileName: string;
  checksums: FileChecksums;
  record: RomPathRecord;
}

export interface RomScanPlan {
  platformId: string;
  platformName: string;
  extensions: string[];
  scanDirs: string[];
}

/** 一次扫描的实时状态。执行过程直接修改其中的字段。 */
export interface RomScanState {
  phase: RomScanPhase;
  progress: RomScanProgress;
  result: RomScanImportResult;
  createdRomIds: string[];
  signal?: AbortSignal;
}

export function createRomScanState(signal?: AbortSignal): RomScanState {
  return {
    phase: "discovering",
    progress: { done: 0, total: 0, currentPath: null, currentBytes: 0, currentTotalBytes: 0 },
    result: { scanned: 0, created: 0, fileNamesAdded: 0, filtered: 0, skipped: [], failed: [] },
    createdRomIds: [],
    signal,
  };
}

interface ScanContext {
  plan: RomScanPlan;
  state: RomScanState;
  pendingPaths: Map<string, RomPathRecord[]>;
  seenMd5: Set<string>;
  lastFlush: number;
}

@Injectable()
export class RomScanImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
  ) {}

  /** `extensions` 须是规范化后的扩展名，例如 `.nes`。 */
  async run(platformId: string, extensions: readonly string[]): Promise<RomScanImportResult> {
    const state = createRomScanState();
    await this.execute(await this.prepare(platformId, extensions), state);
    return state.result;
  }

  async prepare(platformId: string, extensions: readonly string[]): Promise<RomScanPlan> {
    const platform = await this.prisma.platform.findUnique({ where: { id: platformId } });
    if (!platform) throw notFound("PLATFORM", platformId);
    const scanDirs = this.settings.scanDirs();
    if (scanDirs.length === 0) {
      throw new ApiError(422, "ROM_SCAN_DIRS_EMPTY", "尚未配置扫描目录");
    }
    return { platformId, platformName: platform.name, extensions: [...extensions], scanDirs };
  }

  /** 执行扫描。`state.signal` 中止后尽快停下并保存已导入的部分。 */
  async execute(plan: RomScanPlan, state: RomScanState): Promise<void> {
    const context: ScanContext = {
      plan,
      state,
      pendingPaths: new Map(),
      seenMd5: new Set(),
      lastFlush: 0,
    };
    const files = await this.collectFiles(context);
    if (state.signal?.aborted) return;

    state.phase = "importing";
    state.progress.total = files.length;
    const tempRoot = path.join(this.storage.libraryDirectory(), ".tmp");
    await fs.mkdir(tempRoot, { recursive: true });
    const workDir = await fs.mkdtemp(path.join(tempRoot, "import-scan-"));

    try {
      try {
        for (const filePath of files) {
          if (state.signal?.aborted) break;
          setCurrent(state, filePath);
          await this.scanFile(context, filePath, workDir);
          if (state.signal?.aborted) break;
          state.progress.done += 1;
          state.result.scanned += 1;
          if (Date.now() - context.lastFlush >= PATH_FLUSH_INTERVAL_MS) {
            await this.flushPaths(context, false);
          }
        }
      } catch (error) {
        await this.flushPaths(context, false).catch(() => undefined);
        throw error;
      }

      state.phase = "finalizing";
      setCurrent(state, null);
      if (context.pendingPaths.size > 0) await this.flushPaths(context, true);
      else await this.storage.pruneRomPaths();
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }

  private async flushPaths(context: ScanContext, prune: boolean): Promise<void> {
    if (context.pendingPaths.size === 0) return;
    await this.storage.recordRomPaths(
      [...context.pendingPaths.entries()].map(([md5, paths]) => ({ md5, paths })),
      { prune },
    );
    context.pendingPaths.clear();
    context.lastFlush = Date.now();
  }

  private async scanFile(context: ScanContext, filePath: string, workDir: string): Promise<void> {
    const { state } = context;
    const { result, signal } = state;
    const fileName = path.basename(filePath);
    let kind;
    try {
      kind = await archiveKind(filePath, fileName);
    } catch (error) {
      result.failed.push({ path: filePath, reason: failureReason(error, "无法读取文件") });
      return;
    }
    if (kind === "rar" || kind === "7z") {
      result.failed.push({
        path: filePath,
        reason: "目前只支持 zip 压缩包，不能导入 rar 或 7z",
      });
      return;
    }
    if (kind === "zip") {
      const payloads = await this.extractZipPayloads(context, filePath, fileName, workDir);
      for (const payload of payloads) {
        if (signal?.aborted) return;
        await this.importPayload(context, payload);
      }
      return;
    }
    const payload = await this.hashRegularFile(state, filePath, fileName);
    if (payload && !signal?.aborted) await this.importPayload(context, payload);
  }

  private async collectFiles(context: ScanContext): Promise<string[]> {
    const files: string[] = [];
    const seen = new Set<string>();
    for (const scanDir of context.plan.scanDirs) {
      await this.walk(context, scanDir, files, seen);
    }
    return files;
  }

  private async walk(
    context: ScanContext,
    directory: string,
    files: string[],
    seen: Set<string>,
  ): Promise<void> {
    const { state, plan } = context;
    if (state.signal?.aborted) return;
    setCurrent(state, directory);
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      state.result.failed.push({
        path: directory,
        reason: failureReason(error, "无法读取扫描目录"),
      });
      return;
    }
    for (const entry of entries) {
      if (state.signal?.aborted) return;
      if (SKIP_NAMES.has(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await this.walk(context, fullPath, files, seen);
        setCurrent(state, directory);
        continue;
      }
      if (!entry.isFile()) continue;
      const resolved = path.resolve(fullPath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (
        !isArchiveExtension(entry.name.toLowerCase()) &&
        !matchesRomExtension(entry.name, plan.extensions)
      ) {
        state.result.scanned += 1;
        state.result.filtered += 1;
        continue;
      }
      files.push(resolved);
      state.progress.total = files.length;
    }
  }

  private async hashRegularFile(
    state: RomScanState,
    filePath: string,
    fileName: string,
  ): Promise<ScanPayload | null> {
    const recordedName = recordedFileName(fileName, filePath, state.result);
    if (!recordedName) return null;
    try {
      state.progress.currentTotalBytes = (await fs.stat(filePath)).size;
      const checksums = await hashWithProgress(state, filePath, recordedName);
      return {
        sourcePath: filePath,
        fileName: recordedName,
        checksums,
        record: { path: filePath, fileName: recordedName },
      };
    } catch (error) {
      if (!state.signal?.aborted) {
        state.result.failed.push({
          path: filePath,
          reason: failureReason(error, "无法计算文件校验和"),
        });
      }
      return null;
    }
  }

  private async extractZipPayloads(
    context: ScanContext,
    zipPath: string,
    zipName: string,
    workDir: string,
  ): Promise<ScanPayload[]> {
    const { state, plan } = context;
    const { result, signal } = state;
    const extractDir = path.join(workDir, randomUUID());
    try {
      const payload = await collectPayloadFiles(
        zipPath,
        zipName,
        extractDir,
        SCAN_EXTRACT_LIMIT,
        signal,
      );
      const wanted: Array<{ path: string; fileName: string }> = [];
      for (const file of payload.files) {
        if (!matchesRomExtension(file.fileName, plan.extensions)) {
          result.filtered += 1;
          continue;
        }
        const recordedName = recordedFileName(file.fileName, zipPath, result);
        if (recordedName) wanted.push({ path: file.path, fileName: recordedName });
      }
      let totalBytes = 0;
      for (const file of wanted) {
        totalBytes += await fs.stat(file.path).then(
          (stat) => stat.size,
          () => 0,
        );
      }
      state.progress.currentTotalBytes = totalBytes;

      const files: ScanPayload[] = [];
      for (const file of wanted) {
        if (signal?.aborted) return [];
        try {
          const checksums = await hashWithProgress(state, file.path, file.fileName);
          files.push({
            sourcePath: zipPath,
            fileName: file.fileName,
            checksums,
            record: { path: zipPath, fileName: file.fileName, archive: "zip" },
          });
        } catch (error) {
          if (signal?.aborted) return [];
          result.failed.push({
            path: zipPath,
            reason: `${file.fileName}：${failureReason(error, "无法计算压缩包内文件的校验和")}`,
          });
        }
      }
      return files;
    } catch (error) {
      if (!signal?.aborted) {
        result.failed.push({
          path: zipPath,
          reason: failureReason(error, "无法解压压缩包"),
        });
      }
      return [];
    } finally {
      await fs.rm(extractDir, { recursive: true, force: true });
    }
  }

  private async importPayload(context: ScanContext, payload: ScanPayload): Promise<void> {
    const { pendingPaths, seenMd5, state, plan } = context;
    const { result } = state;
    const { checksums, fileName, record, sourcePath } = payload;
    const conflict = await this.checksumConflict(checksums);
    if (conflict) {
      result.skipped.push({ path: sourcePath, reason: conflictReason(fileName, conflict) });
      return;
    }

    const namesBefore = await this.storage.readRomFileNamesByMd5(checksums.md5);
    const existed = namesBefore.length > 0 || seenMd5.has(checksums.md5);
    const recorded = await this.storage.recordRomCatalogByMd5(
      checksums.md5,
      {
        size: checksums.size,
        crc32: checksums.crc32,
        md5: checksums.md5,
        sha1: checksums.sha1,
      },
      [fileName],
    );
    if (!recorded) {
      result.skipped.push({
        path: sourcePath,
        reason: conflictReason(fileName, "目录中已有 MD5 相同但 SHA-1 或大小不同的记录"),
      });
      return;
    }
    if (existed) {
      const namesAfter = await this.storage.readRomFileNamesByMd5(checksums.md5);
      result.fileNamesAdded += namesAfter.filter((name) => !namesBefore.includes(name)).length;
    }
    seenMd5.add(checksums.md5);

    const current = pendingPaths.get(checksums.md5) ?? [];
    current.push(record);
    pendingPaths.set(checksums.md5, current);

    const created = await this.ensureRom(plan.platformId, payload);
    if (created === "conflict") {
      result.skipped.push({
        path: sourcePath,
        reason: conflictReason(fileName, "该平台已有 MD5 相同但 SHA-1 或大小不同的 ROM"),
      });
      return;
    }
    if (created) {
      result.created += 1;
      state.createdRomIds.push(created.id);
    }
  }

  private async checksumConflict(checksums: FileChecksums): Promise<string | null> {
    const rows = await this.prisma.rom.findMany({
      where: { md5: checksums.md5 },
      select: { sha1: true, size: true },
    });
    for (const row of rows) {
      if (row.sha1 && row.sha1 !== checksums.sha1) {
        return "已有 MD5 相同但 SHA-1 不同的 ROM";
      }
      const size = Number(row.size);
      if (size > 0 && size !== checksums.size) {
        return "已有 MD5 相同但大小不同的 ROM";
      }
    }
    return null;
  }

  private async ensureRom(
    platformId: string,
    payload: ScanPayload,
  ): Promise<{ id: string } | null | "conflict"> {
    const { checksums, fileName } = payload;
    return this.prisma.write(async (tx) => {
      const existing = await tx.rom.findMany({
        where: { platformId, md5: checksums.md5 },
        select: { id: true, sha1: true, size: true },
      });
      if (
        existing.some(
          (row) =>
            (row.sha1 && row.sha1 !== checksums.sha1) ||
            (Number(row.size) > 0 && Number(row.size) !== checksums.size),
        )
      ) {
        return "conflict";
      }
      if (existing.length > 0) return null;
      const rom = await tx.rom.create({
        data: {
          platformId,
          fileName,
          size: BigInt(checksums.size),
          crc32: checksums.crc32,
          md5: checksums.md5,
          sha1: checksums.sha1,
        },
      });
      return { id: rom.id };
    });
  }
}

function setCurrent(state: RomScanState, currentPath: string | null): void {
  state.progress.currentPath = currentPath;
  state.progress.currentBytes = 0;
  state.progress.currentTotalBytes = 0;
}

function hashWithProgress(
  state: RomScanState,
  filePath: string,
  fileName: string,
): Promise<FileChecksums> {
  return checksumFile(filePath, fileName, {
    signal: state.signal,
    onBytes: (bytes) => {
      state.progress.currentBytes += bytes;
    },
  });
}

async function archiveKind(filePath: string, fileName: string) {
  const head = Buffer.alloc(16);
  const handle = await fs.open(filePath, "r");
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(head, 0, head.length, 0));
  } finally {
    await handle.close();
  }
  return detectArchive(head.subarray(0, bytesRead), fileName);
}

function recordedFileName(
  fileName: string,
  sourcePath: string,
  result: RomScanImportResult,
): string | null {
  const name = fileName.trim();
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.length > 500 ||
    /[\\/\u0000-\u001f\u007f]/.test(name)
  ) {
    result.failed.push({ path: sourcePath, reason: "文件名无效" });
    return null;
  }
  return name;
}

function conflictReason(fileName: string, reason: string): string {
  return `${fileName}：${reason}`;
}

function failureReason(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Injectable } from "@nestjs/common";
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

export interface RomScanIssue {
  path: string;
  reason: string;
}

export interface RomScanImportResult {
  scanned: number;
  created: number;
  fileNamesAdded: number;
  skipped: RomScanIssue[];
  failed: RomScanIssue[];
}

interface ScanPayload {
  sourcePath: string;
  fileName: string;
  checksums: FileChecksums;
  record: RomPathRecord;
}

@Injectable()
export class RomScanImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
  ) {}

  async run(platformId: string): Promise<RomScanImportResult> {
    if (!(await this.prisma.platform.findUnique({ where: { id: platformId } }))) {
      throw notFound("PLATFORM", platformId);
    }
    const scanDirs = this.settings.scanDirs();
    if (scanDirs.length === 0) {
      throw new ApiError(422, "ROM_SCAN_DIRS_EMPTY", "尚未配置扫描目录");
    }

    const result: RomScanImportResult = {
      scanned: 0,
      created: 0,
      fileNamesAdded: 0,
      skipped: [],
      failed: [],
    };
    const pathsByMd5 = new Map<string, RomPathRecord[]>();
    const seenMd5 = new Set<string>();
    const files = await this.collectFiles(scanDirs, result);
    const tempRoot = path.join(this.storage.libraryDirectory(), ".tmp");
    await fs.mkdir(tempRoot, { recursive: true });
    const workDir = await fs.mkdtemp(path.join(tempRoot, "import-scan-"));

    try {
      for (const filePath of files) {
        result.scanned += 1;
        const fileName = path.basename(filePath);
        let kind;
        try {
          kind = await archiveKind(filePath, fileName);
        } catch (error) {
          result.failed.push({ path: filePath, reason: failureReason(error, "无法读取文件") });
          continue;
        }
        if (kind === "rar" || kind === "7z") {
          result.failed.push({
            path: filePath,
            reason: "目前只支持 zip 压缩包，不能导入 rar 或 7z",
          });
          continue;
        }
        if (kind === "zip") {
          const payloads = await this.extractZipPayloads(filePath, fileName, workDir, result);
          for (const payload of payloads) {
            await this.importPayload(platformId, payload, pathsByMd5, seenMd5, result);
          }
          continue;
        }
        const payload = await this.hashRegularFile(filePath, fileName, result);
        if (payload) {
          await this.importPayload(platformId, payload, pathsByMd5, seenMd5, result);
        }
      }

      if (pathsByMd5.size > 0) {
        await this.storage.recordRomPaths(
          [...pathsByMd5.entries()].map(([md5, paths]) => ({ md5, paths })),
        );
      }
      await this.storage.pruneRomPaths();
      return result;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }

  private async collectFiles(
    scanDirs: string[],
    result: RomScanImportResult,
  ): Promise<string[]> {
    const files: string[] = [];
    const seen = new Set<string>();
    for (const scanDir of scanDirs) {
      try {
        await this.walk(scanDir, files, seen, result);
      } catch (error) {
        result.failed.push({
          path: scanDir,
          reason: failureReason(error, "无法读取扫描目录"),
        });
      }
    }
    return files;
  }

  private async walk(
    directory: string,
    files: string[],
    seen: Set<string>,
    result: RomScanImportResult,
  ): Promise<void> {
    const entries: Dirent[] = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        try {
          await this.walk(fullPath, files, seen, result);
        } catch (error) {
          result.failed.push({
            path: fullPath,
            reason: failureReason(error, "无法读取扫描目录"),
          });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const resolved = path.resolve(fullPath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      files.push(resolved);
    }
  }

  private async hashRegularFile(
    filePath: string,
    fileName: string,
    result: RomScanImportResult,
  ): Promise<ScanPayload | null> {
    const recordedName = recordedFileName(fileName, filePath, result);
    if (!recordedName) return null;
    try {
      const checksums = await checksumFile(filePath, recordedName);
      return {
        sourcePath: filePath,
        fileName: recordedName,
        checksums,
        record: { path: filePath, fileName: recordedName },
      };
    } catch (error) {
      result.failed.push({ path: filePath, reason: failureReason(error, "无法计算文件校验和") });
      return null;
    }
  }

  private async extractZipPayloads(
    zipPath: string,
    zipName: string,
    workDir: string,
    result: RomScanImportResult,
  ): Promise<ScanPayload[]> {
    const extractDir = path.join(workDir, randomUUID());
    try {
      const payload = await collectPayloadFiles(
        zipPath,
        zipName,
        extractDir,
        SCAN_EXTRACT_LIMIT,
      );
      const files: ScanPayload[] = [];
      for (const file of payload.files) {
        const recordedName = recordedFileName(file.fileName, zipPath, result);
        if (!recordedName) continue;
        try {
          const checksums = await checksumFile(file.path, recordedName);
          files.push({
            sourcePath: zipPath,
            fileName: recordedName,
            checksums,
            record: { path: zipPath, fileName: recordedName, archive: "zip" },
          });
        } catch (error) {
          result.failed.push({
            path: zipPath,
            reason: `${recordedName}：${failureReason(error, "无法计算压缩包内文件的校验和")}`,
          });
        }
      }
      return files;
    } catch (error) {
      result.failed.push({
        path: zipPath,
        reason: failureReason(error, "无法解压压缩包"),
      });
      return [];
    } finally {
      await fs.rm(extractDir, { recursive: true, force: true });
    }
  }

  private async importPayload(
    platformId: string,
    payload: ScanPayload,
    pathsByMd5: Map<string, RomPathRecord[]>,
    seenMd5: Set<string>,
    result: RomScanImportResult,
  ): Promise<void> {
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

    const current = pathsByMd5.get(checksums.md5) ?? [];
    current.push(record);
    pathsByMd5.set(checksums.md5, current);

    const created = await this.ensureRom(platformId, payload);
    if (created === "conflict") {
      result.skipped.push({
        path: sourcePath,
        reason: conflictReason(fileName, "该平台已有 MD5 相同但 SHA-1 或大小不同的 ROM"),
      });
      return;
    }
    if (created) result.created += 1;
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
  ): Promise<boolean | "conflict"> {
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
      if (existing.length > 0) return false;
      await tx.rom.create({
        data: {
          platformId,
          fileName,
          size: BigInt(checksums.size),
          crc32: checksums.crc32,
          md5: checksums.md5,
          sha1: checksums.sha1,
        },
      });
      return true;
    });
  }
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

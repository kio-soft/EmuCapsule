import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { isCloudProvider } from "@emucapsule/shared";
import type { CloudLink } from "@prisma/client";
import { ApiError, notFound } from "../../common/errors";
import { PrismaService } from "../../prisma/prisma.service";
import { checksumFile, collectPayloadFiles, type FileChecksums } from "./archive";
import { downloadToFile, looksLikeHtml } from "./cloud-http";
import { CloudLinkStorageService } from "./cloud-link-storage.service";
import { createOwnedCloudLink } from "./cloud-link.create";
import { parseCtfileShare, resolveCtfileDownload } from "./ctfile-download";

export interface CloudTestDownloadMatch {
  romId: string;
  fileName: string;
  md5: string;
  attached: boolean;
  alreadyHadLink: boolean;
}

export interface CloudTestDownloadResult {
  downloadedFileName: string;
  archive: boolean;
  files: FileChecksums[];
  matches: CloudTestDownloadMatch[];
  updatedCurrentRom: boolean;
}

@Injectable()
export class CloudTestDownloadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly files: CloudLinkStorageService,
  ) {}

  async run(linkId: string): Promise<CloudTestDownloadResult> {
    const link = await this.prisma.cloudLink.findUnique({ where: { id: linkId } });
    if (!link) throw notFound("CLOUD_LINK", linkId);

    const maxBytes = this.config.getOrThrow<number>("maxUploadBytes");
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-cloud-"));
    const downloadPath = path.join(workDir, "download.bin");
    try {
      const downloaded = await this.downloadLink(link, downloadPath, maxBytes);
      const head = Buffer.alloc(64);
      const handle = await fs.open(downloadPath, "r");
      try {
        await handle.read(head, 0, head.length, 0);
      } finally {
        await handle.close();
      }
      if (looksLikeHtml(head, downloaded.contentType)) {
        throw new ApiError(
          502,
          "CLOUD_DOWNLOAD_FAILED",
          "网盘返回了网页，无法直接取得文件。请确认链接可下载，或该网盘目前需要登录。",
        );
      }

      const payload = await collectPayloadFiles(
        downloadPath,
        downloaded.fileName,
        workDir,
        maxBytes,
      );
      const files: FileChecksums[] = [];
      for (const file of payload.files) {
        files.push(await checksumFile(file.path, file.fileName));
      }

      const platformId = await this.platformIdOf(link);
      const matches = await this.attachMatches(link, files, platformId);
      const updatedCurrentRom = await this.fillCurrentRom(link, files);
      const romIds = new Set(matches.map((item) => item.romId));
      if (link.romId) romIds.add(link.romId);
      for (const romId of romIds) await this.files.syncRom(romId);
      return {
        downloadedFileName: downloaded.fileName,
        archive: payload.archive,
        files,
        matches,
        updatedCurrentRom,
      };
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async downloadLink(
    link: CloudLink,
    destination: string,
    maxBytes: number,
  ): Promise<{ fileName: string; contentType: string }> {
    const timeoutMs = 10 * 60 * 1000;
    const ctfile = link.provider === "ctfile" || parseCtfileShare(link.url, link.password);
    if (ctfile) {
      const resolved = await resolveCtfileDownload(link.url, link.password);
      const downloaded = await downloadToFile(resolved.url, destination, maxBytes, timeoutMs);
      return {
        fileName: resolved.fileName || downloaded.fileName,
        contentType: downloaded.contentType,
      };
    }

    const downloaded = await downloadToFile(link.url, destination, maxBytes, timeoutMs);
    return {
      fileName: downloaded.fileName === "download.bin" ? fileNameFromUrl(link.url) : downloaded.fileName,
      contentType: downloaded.contentType,
    };
  }

  private async platformIdOf(link: CloudLink): Promise<string | null> {
    if (link.romId) {
      const rom = await this.prisma.rom.findUnique({
        where: { id: link.romId },
        select: { platformId: true },
      });
      return rom?.platformId ?? null;
    }
    if (link.releaseId) {
      const release = await this.prisma.release.findUnique({
        where: { id: link.releaseId },
        select: { game: { select: { platformId: true } } },
      });
      return release?.game.platformId ?? null;
    }
    return null;
  }

  private async attachMatches(
    link: CloudLink,
    files: FileChecksums[],
    platformId: string | null,
  ): Promise<CloudTestDownloadMatch[]> {
    const md5s = [...new Set(files.map((file) => file.md5))];
    if (md5s.length === 0) return [];
    const roms = await this.prisma.rom.findMany({
      where: {
        md5: { in: md5s },
        ...(platformId ? { platformId } : {}),
      },
      select: { id: true, fileName: true, md5: true },
      orderBy: [{ fileName: "asc" }, { id: "asc" }],
    });
    const matches: CloudTestDownloadMatch[] = [];
    await this.prisma.write(async (tx) => {
      for (const rom of roms) {
        if (!rom.md5) continue;
        if (rom.id === link.romId) {
          matches.push({
            romId: rom.id,
            fileName: rom.fileName,
            md5: rom.md5,
            attached: false,
            alreadyHadLink: true,
          });
          continue;
        }
        if (!isCloudProvider(link.provider)) {
          throw new ApiError(422, "PROVIDER_UNKNOWN", "字段取值不在允许的范围内");
        }
        const result = await createOwnedCloudLink(tx, "rom", rom.id, {
          provider: link.provider,
          url: link.url,
          password: link.password,
          note: link.note,
        });
        matches.push({
          romId: rom.id,
          fileName: rom.fileName,
          md5: rom.md5,
          attached: !result.duplicate,
          alreadyHadLink: result.duplicate,
        });
      }
    });
    return matches;
  }

  private async fillCurrentRom(link: CloudLink, files: FileChecksums[]): Promise<boolean> {
    if (!link.romId || files.length !== 1) return false;
    const file = files[0]!;
    const rom = await this.prisma.rom.findUnique({ where: { id: link.romId } });
    if (!rom || rom.md5) return false;
    await this.prisma.write((tx) =>
      tx.rom.update({
        where: { id: rom.id },
        data: {
          size: BigInt(file.size),
          crc32: file.crc32,
          md5: file.md5,
          sha1: file.sha1,
        },
      }),
    );
    return true;
  }
}

function fileNameFromUrl(value: string): string {
  try {
    const name = path.basename(new URL(value).pathname);
    return name && name !== "/" ? decodeURIComponent(name) : "download.bin";
  } catch {
    return "download.bin";
  }
}

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { Injectable } from "@nestjs/common";
import { isScrapeSourceId, type ScrapeSourceId } from "@emucapsule/shared";
import type { MediaAsset } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { inspectMedia } from "../media/media-info";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import {
  StorageService,
  type StagedObject,
  type StoredObject,
} from "../storage/storage.service";
import { responseError, ScrapeError } from "./adapters/common";
import { ScrapeRegistry } from "./scrape-registry";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
blocked.addAddress("::", "ipv6");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fc00::", 7, "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");

function dimension(value: number | null): number | null {
  return value !== null && value >= 0 && value <= 2_147_483_647 ? value : null;
}

@Injectable()
export class MediaFetchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly cleanup: StorageCleanupService,
    private readonly registry: ScrapeRegistry,
  ) {}

  private async checkUrl(url: URL, source: ScrapeSourceId): Promise<void> {
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    ) {
      throw new ScrapeError("媒体地址无效", source, "permanent");
    }
    const configured = [
      this.registry.config.regvault.baseUrl,
      this.registry.config.hfsplay.baseUrl,
      this.registry.config.launchbox.archiveUrl,
    ];
    for (const base of configured) {
      try {
        if (base && new URL(base).origin === url.origin) return;
      } catch {
        // 忽略无效的配置地址，后续仍检查目标地址。
      }
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let addresses: Array<{ address: string; family: number }>;
    if (isIP(host)) {
      addresses = [{ address: host, family: isIP(host) }];
    } else {
      try {
        addresses = await lookup(host, { all: true });
      } catch {
        throw new ScrapeError("无法解析媒体服务器地址", source, "transient");
      }
    }
    for (const item of addresses) {
      const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(item.address);
      const address = mapped?.[1] ?? item.address;
      const family = isIP(address);
      if (family && blocked.check(address, family === 4 ? "ipv4" : "ipv6")) {
        throw new ScrapeError("媒体地址指向本地或私有网络，已拒绝下载", source, "permanent");
      }
    }
  }

  /** 下载一个待处理媒体。错误抛给调用方决定重试。 */
  async download(mediaId: string): Promise<void> {
    const media = await this.prisma.mediaAsset.findUnique({ where: { id: mediaId } });
    if (!media || media.status !== "pending") return;
    if (!isScrapeSourceId(media.source)) {
      throw new ScrapeError("媒体来源无效", "media", "permanent");
    }
    const source = media.source;
    if (!(await this.registry.adapter(source).isConfigured())) {
      throw new ScrapeError("这个刮削来源尚未配置", source, "disabled");
    }
    if (!media.sourceUrl) {
      throw new ScrapeError("媒体没有来源地址", source, "not-found");
    }

    let staged: StagedObject | undefined;
    let stored: StoredObject | undefined;
    try {
      staged = await this.fetchToStage(source, media.sourceUrl);
      if (staged.size === 0) {
        throw new ScrapeError("媒体内容为空", source, "permanent");
      }
      const head = await this.storage.readStaged(staged, 1024 * 1024);
      const info = inspectMedia(head);
      const prefix = head.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
      if (
        info.contentType === "application/octet-stream" &&
        (prefix.startsWith("<!doctype html") ||
          prefix.startsWith("<html") ||
          prefix.startsWith("<?xml"))
      ) {
        throw new ScrapeError("媒体服务器返回了网页内容", source, "permanent");
      }
      const ready = staged;
      await this.prisma.write(async (tx) => {
        const current = await tx.mediaAsset.findUnique({ where: { id: media.id } });
        if (!current || !samePending(current, media)) return;
        stored = await this.storage.commit(ready, "media");
        await tx.mediaAsset.update({
          where: { id: media.id },
          data: {
            storageKey: stored.storageKey,
            status: "stored",
            checksum: stored.sha1,
            crc32: stored.crc32,
            md5: stored.md5,
            size: BigInt(stored.size),
            width: dimension(info.width),
            height: dimension(info.height),
            error: null,
          },
        });
        if (current.storageKey && current.storageKey !== stored.storageKey) {
          await this.cleanup.release(tx, [current.storageKey]);
        }
        if (current.scrapeJobId) {
          await tx.scrapeLog.create({
            data: {
              jobId: current.scrapeJobId,
              level: "info",
              message: `媒体已保存：${current.mediaType}（${current.id}）`,
            },
          });
        }
      });
    } catch (error) {
      if (stored) {
        const key = (stored as StoredObject).storageKey;
        await this.prisma
          .write((tx) => this.cleanup.release(tx, [key]))
          .catch(() => undefined);
      }
      throw error;
    } finally {
      if (staged) await this.storage.discard(staged);
    }
  }

  private async fetchToStage(source: ScrapeSourceId, sourceUrl: string): Promise<StagedObject> {
    const limiter = this.registry.limiter(source);
    // 认证可能单独占用限速器，先取得认证信息。
    let request = await this.registry.mediaRequest(source, sourceUrl);
    const max = this.registry.config.mediaMaxBytes;
    const signal = AbortSignal.timeout(
      Math.max(this.registry.config.httpTimeoutMs, 120_000),
    );

    return limiter.run(async () => {
      let current = sourceUrl;
      for (let redirects = 0; redirects <= 5; redirects++) {
        let url: URL;
        try {
          url = new URL(request.url);
        } catch {
          throw new ScrapeError("媒体地址无效", source, "permanent");
        }
        await this.checkUrl(url, source);
        let response: Response;
        try {
          response = await this.registry.fetch(url, {
            headers: request.headers,
            redirect: "manual",
            signal,
          });
        } catch {
          throw new ScrapeError("媒体下载失败或超时", source, "transient");
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => undefined);
          if (!location) {
            throw new ScrapeError("媒体重定向缺少目标地址", source, "permanent");
          }
          try {
            current = new URL(location, current).toString();
          } catch {
            throw new ScrapeError("媒体重定向地址无效", source, "permanent");
          }
          // 重定向目标若需要重新认证，避免在限速器内再次申请同一限速器。
          if (source === "screenscraper") {
            request = { url: this.registry.screenscraper.authorizeMedia(current), headers: {} };
          } else {
            const previousOrigin = new URL(url).origin;
            const nextOrigin = new URL(current).origin;
            request = {
              url: current,
              headers: previousOrigin === nextOrigin ? request.headers : {},
            };
          }
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw responseError(limiter, response);
        }
        if (!response.body) {
          throw new ScrapeError("媒体内容为空", source, "permanent");
        }
        const length = Number(response.headers.get("content-length"));
        if (Number.isFinite(length) && length > max) {
          await response.body.cancel().catch(() => undefined);
          throw new ScrapeError("媒体文件超过大小限制", source, "permanent");
        }
        const type = (response.headers.get("content-type") ?? "").toLowerCase();
        if (type.startsWith("text/html")) {
          await response.body.cancel().catch(() => undefined);
          throw new ScrapeError("媒体服务器返回了网页内容", source, "permanent");
        }

        const body = Readable.fromWeb(
          response.body as import("node:stream/web").ReadableStream,
        );
        async function* limited(): AsyncGenerator<Buffer> {
          let size = 0;
          try {
            for await (const chunk of body) {
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
              size += buffer.length;
              if (size > max) {
                throw new ScrapeError("媒体文件超过大小限制", source, "permanent");
              }
              yield buffer;
            }
          } catch (error) {
            if (error instanceof ScrapeError) throw error;
            throw new ScrapeError("媒体下载中断或超时", source, "transient");
          } finally {
            body.destroy();
          }
        }
        return this.storage.stage(Readable.from(limited()));
      }
      throw new ScrapeError("媒体重定向次数过多", source, "permanent");
    });
  }
}

function samePending(current: MediaAsset, original: MediaAsset): boolean {
  return (
    current.status === "pending" &&
    current.sourceUrl === original.sourceUrl &&
    current.source === original.source &&
    current.gameId === original.gameId &&
    current.releaseId === original.releaseId &&
    current.romId === original.romId &&
    current.mediaType === original.mediaType &&
    current.region === original.region
  );
}

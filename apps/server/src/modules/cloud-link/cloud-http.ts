import { lookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ApiError } from "../../common/errors";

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

const USER_AGENT = "Mozilla/5.0";

export async function assertPublicHttpUrl(value: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError(422, "URL_INVALID", "网盘地址不是有效的 URL");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password
  ) {
    throw new ApiError(422, "URL_INVALID", "网盘地址不是有效的 URL");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: Array<{ address: string; family: number }>;
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "无法解析网盘服务器地址");
    }
  }
  for (const item of addresses) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(item.address);
    const address = mapped?.[1] ?? item.address;
    const family = isIP(address);
    if (family && blocked.check(address, family === 4 ? "ipv4" : "ipv6")) {
      throw new ApiError(422, "CLOUD_DOWNLOAD_BLOCKED", "网盘地址指向本地或私有网络，已拒绝下载");
    }
  }
  return url;
}

export async function fetchPublic(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const timeoutMs = init.timeoutMs ?? 30_000;
  let current = url;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const parsed = await assertPublicHttpUrl(current);
    let response: Response;
    try {
      response = await fetch(parsed, {
        ...init,
        redirect: "manual",
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
        headers: {
          "User-Agent": USER_AGENT,
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘下载失败或超时");
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘重定向缺少目标地址");
      }
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘重定向地址无效");
      }
      continue;
    }
    return response;
  }
  throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘重定向次数过多");
}

export async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘返回了无法解析的内容");
  }
}

export function headerFileName(response: Response, fallback: string): string {
  const header = response.headers.get("content-disposition") ?? "";
  const utf = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf?.[1]) {
    try {
      return decodeURIComponent(utf[1].trim().replace(/^"+|"+$/g, ""));
    } catch {
      // 忽略无法解码的文件名，继续尝试普通 filename。
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(header);
  const name = (plain?.[1] ?? plain?.[2] ?? "").trim();
  return name || fallback;
}

export async function downloadToFile(
  url: string,
  destination: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ size: number; contentType: string; fileName: string }> {
  const response = await fetchPublic(url, { timeoutMs });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", `网盘下载失败（${response.status}）`);
  }
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "网盘文件超过大小限制");
  }
  if (!response.body) {
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘没有返回文件内容");
  }
  const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
  let size = 0;
  const limiter = async function* (): AsyncGenerator<Buffer> {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      if (size > maxBytes) {
        throw new ApiError(413, "PAYLOAD_TOO_LARGE", "网盘文件超过大小限制");
      }
      yield buffer;
    }
  };
  try {
    await pipeline(Readable.from(limiter()), createWriteStream(destination, { flags: "wx" }));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘文件写入失败");
  }
  if (size === 0) {
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "网盘文件内容为空");
  }
  return {
    size,
    contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
    fileName: headerFileName(response, "download.bin"),
  };
}

export function looksLikeHtml(buffer: Buffer, contentType = ""): boolean {
  if (contentType.startsWith("text/html") || contentType.startsWith("application/xhtml")) {
    return true;
  }
  const prefix = buffer.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
  return prefix.startsWith("<!doctype html") || prefix.startsWith("<html");
}

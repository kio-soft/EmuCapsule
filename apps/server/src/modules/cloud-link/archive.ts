import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import * as yauzl from "yauzl";
import { ApiError } from "../../common/errors";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export interface FileChecksums {
  fileName: string;
  size: number;
  crc32: string;
  md5: string;
  sha1: string;
}

export type ArchiveKind = "zip" | "rar" | "7z" | null;

export function detectArchive(buffer: Buffer, fileName: string): ArchiveKind {
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) return "zip";
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x52, 0x61, 0x72, 0x21]))) {
    return "rar";
  }
  if (
    buffer.length >= 6 &&
    buffer.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))
  ) {
    return "7z";
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".rar")) return "rar";
  if (lower.endsWith(".7z")) return "7z";
  return null;
}

export interface FileReadOptions {
  signal?: AbortSignal;
  /** 每读完一块数据调用一次，参数是这一块的字节数。 */
  onBytes?: (bytes: number) => void;
}

export async function checksumFile(
  filePath: string,
  fileName: string,
  options: FileReadOptions = {},
): Promise<FileChecksums> {
  const md5 = createHash("md5");
  const sha1 = createHash("sha1");
  let crc = 0xffffffff;
  let size = 0;
  for await (const chunk of createReadStream(filePath, { signal: options.signal })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    md5.update(buffer);
    sha1.update(buffer);
    size += buffer.length;
    for (let i = 0; i < buffer.length; i++) {
      crc = CRC_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
    }
    options.onBytes?.(buffer.length);
  }
  return {
    fileName,
    size,
    crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0"),
    md5: md5.digest("hex"),
    sha1: sha1.digest("hex"),
  };
}

function safeEntryPath(root: string, entryName: string): string {
  const normalized = entryName.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new ApiError(422, "CLOUD_ARCHIVE_INVALID", "压缩包内包含不安全的路径");
  }
  const resolved = path.resolve(root, normalized);
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new ApiError(422, "CLOUD_ARCHIVE_INVALID", "压缩包内包含不安全的路径");
  }
  return resolved;
}

function skipEntry(name: string): boolean {
  const base = path.posix.basename(name.replace(/\\/g, "/"));
  return (
    name.endsWith("/") ||
    name.includes("__MACOSX/") ||
    base === ".DS_Store" ||
    base === "Thumbs.db"
  );
}

export async function extractZip(
  zipPath: string,
  destination: string,
  maxBytes: number,
  maxFiles: number,
  signal?: AbortSignal,
): Promise<string[]> {
  await fs.mkdir(destination, { recursive: true });
  const zip = await yauzl.openPromise(zipPath, { lazyEntries: true, autoClose: false });
  const files: string[] = [];
  let total = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: yauzl.Entry) => {
        void (async () => {
          try {
            signal?.throwIfAborted();
            if (skipEntry(entry.fileName)) {
              zip.readEntry();
              return;
            }
            if (files.length >= maxFiles) {
              throw new ApiError(413, "PAYLOAD_TOO_LARGE", "压缩包内文件过多");
            }
            const target = safeEntryPath(destination, entry.fileName);
            await fs.mkdir(path.dirname(target), { recursive: true });
            const stream = await zip.openReadStreamPromise(entry);
            const limiter = async function* (): AsyncGenerator<Buffer> {
              for await (const chunk of stream) {
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
                total += buffer.length;
                if (total > maxBytes) {
                  throw new ApiError(413, "PAYLOAD_TOO_LARGE", "解压后的文件超过大小限制");
                }
                yield buffer;
              }
            };
            await pipeline(limiter(), createWriteStream(target, { flags: "wx" }), { signal });
            files.push(target);
            zip.readEntry();
          } catch (error) {
            reject(error);
          }
        })();
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  if (files.length === 0) {
    throw new ApiError(422, "CLOUD_ARCHIVE_EMPTY", "压缩包里没有可核对的文件");
  }
  return files;
}

export async function collectPayloadFiles(
  sourcePath: string,
  fileName: string,
  workDir: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ archive: boolean; files: Array<{ path: string; fileName: string }> }> {
  const head = Buffer.alloc(16);
  const handle = await fs.open(sourcePath, "r");
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(head, 0, head.length, 0));
  } finally {
    await handle.close();
  }
  const kind = detectArchive(head.subarray(0, bytesRead), fileName);
  if (kind === "rar" || kind === "7z") {
    throw new ApiError(422, "CLOUD_ARCHIVE_UNSUPPORTED", "目前只支持解压 zip 压缩包");
  }
  if (kind !== "zip") {
    return { archive: false, files: [{ path: sourcePath, fileName }] };
  }

  const extracted = await extractZip(
    sourcePath,
    path.join(workDir, "unzipped"),
    maxBytes,
    100,
    signal,
  );
  const files: Array<{ path: string; fileName: string }> = [];
  for (const extractedPath of extracted) {
    signal?.throwIfAborted();
    const nestedName = path.basename(extractedPath);
    const nestedHead = Buffer.alloc(16);
    const nested = await fs.open(extractedPath, "r");
    let nestedRead = 0;
    try {
      ({ bytesRead: nestedRead } = await nested.read(nestedHead, 0, nestedHead.length, 0));
    } finally {
      await nested.close();
    }
    const nestedKind = detectArchive(nestedHead.subarray(0, nestedRead), nestedName);
    if (nestedKind === "zip") {
      const nestedDir = path.join(workDir, `nested-${files.length}`);
      const nestedFiles = await extractZip(extractedPath, nestedDir, maxBytes, 100, signal);
      for (const nestedFile of nestedFiles) {
        files.push({ path: nestedFile, fileName: path.basename(nestedFile) });
      }
      continue;
    }
    if (nestedKind === "rar" || nestedKind === "7z") {
      throw new ApiError(422, "CLOUD_ARCHIVE_UNSUPPORTED", "目前只支持解压 zip 压缩包");
    }
    files.push({ path: extractedPath, fileName: nestedName });
  }
  return { archive: true, files };
}

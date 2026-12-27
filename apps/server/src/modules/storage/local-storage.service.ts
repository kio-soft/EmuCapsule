import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { ApiError } from "../../common/errors";
import {
  StorageService,
  type ByteRange,
  type Checksums,
  type StagedObject,
  type StorageInput,
  type StorageNamespace,
  type StoredObject,
} from "./storage.service";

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

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export class LocalStorageService extends StorageService {
  private readonly root: string;
  private readonly temp: string;

  constructor(root: string) {
    super();
    this.root = path.resolve(root);
    this.temp = path.join(this.root, ".tmp");
  }

  private resolve(key: string): string {
    const parts = key.split("/");
    if (
      parts.length === 0 ||
      parts.some(
        (part) =>
          !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) ||
          part.endsWith("."),
      )
    ) {
      throw new ApiError(400, "STORAGE_KEY_INVALID", "存储键无效");
    }
    const resolved = path.resolve(this.root, ...parts);
    const relative = path.relative(this.root, resolved);
    if (
      relative === "" ||
      relative.startsWith("..") ||
      path.isAbsolute(relative)
    ) {
      throw new ApiError(400, "STORAGE_KEY_INVALID", "存储键无效");
    }
    return resolved;
  }

  private tempPath(staged: StagedObject): string {
    if (!/^[a-f0-9-]{36}$/.test(staged.stagingId)) {
      throw new ApiError(400, "STORAGE_KEY_INVALID", "临时存储键无效");
    }
    return path.join(this.temp, staged.stagingId);
  }

  async stage(input: StorageInput): Promise<StagedObject> {
    await fs.mkdir(this.temp, { recursive: true });
    const stagingId = randomUUID();
    const target = path.join(this.temp, stagingId);
    const md5 = createHash("md5");
    const sha1 = createHash("sha1");
    let crc = 0xffffffff;
    let size = 0;

    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback): void {
        try {
          md5.update(chunk);
          sha1.update(chunk);
          size += chunk.length;
          for (let i = 0; i < chunk.length; i++) {
            crc = CRC_TABLE[(crc ^ chunk[i]!) & 0xff]! ^ (crc >>> 8);
          }
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    });

    try {
      const source = Buffer.isBuffer(input) ? Readable.from([input]) : input;
      await pipeline(
        source,
        hasher,
        createWriteStream(target, { flags: "wx" }),
      );
      return {
        stagingId,
        size,
        crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0"),
        md5: md5.digest("hex"),
        sha1: sha1.digest("hex"),
      };
    } catch (error) {
      await fs.rm(target, { force: true });
      throw error;
    }
  }

  async commit(
    staged: StagedObject,
    namespace: StorageNamespace,
  ): Promise<StoredObject> {
    const storageKey = `${namespace}/${staged.sha1.slice(0, 2)}/${staged.sha1}`;
    const target = this.resolve(storageKey);
    const source = this.tempPath(staged);
    await fs.mkdir(path.dirname(target), { recursive: true });

    if (await this.exists(storageKey)) {
      await this.discard(staged);
      return { ...checksums(staged), storageKey, deduplicated: true };
    }
    await fs.rename(source, target);
    return { ...checksums(staged), storageKey, deduplicated: false };
  }

  async discard(staged: StagedObject): Promise<void> {
    await fs.rm(this.tempPath(staged), { force: true });
  }

  async readStaged(staged: StagedObject, length: number): Promise<Buffer> {
    const handle = await fs.open(this.tempPath(staged), "r");
    try {
      const buffer = Buffer.alloc(Math.min(length, staged.size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async write(
    input: StorageInput,
    namespace: StorageNamespace,
  ): Promise<StoredObject> {
    const staged = await this.stage(input);
    try {
      return await this.commit(staged, namespace);
    } finally {
      await this.discard(staged);
    }
  }

  async writeAt(key: string, input: StorageInput): Promise<Checksums> {
    const target = this.resolve(key);
    const staged = await this.stage(input);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(this.tempPath(staged), target);
      return checksums(staged);
    } finally {
      await this.discard(staged);
    }
  }

  async read(key: string, range?: ByteRange): Promise<Readable> {
    const target = this.resolve(key);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(target, "r");
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
      }
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
      }
      return handle.createReadStream(
        range ? { start: range.start, end: range.end } : undefined,
      );
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await fs.stat(this.resolve(key))).isFile();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }

  async size(key: string): Promise<number> {
    try {
      const stat = await fs.stat(this.resolve(key));
      if (!stat.isFile()) {
        throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
      }
      return stat.size;
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
      }
      throw error;
    }
  }

  async check(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    await fs.access(this.root, constants.R_OK | constants.W_OK);
    const probe = path.join(this.root, `.health-${randomUUID()}`);
    await fs.writeFile(probe, "", { flag: "wx" });
    await fs.rm(probe, { force: true });
  }
}

function checksums(value: Checksums): Checksums {
  return {
    size: value.size,
    crc32: value.crc32,
    md5: value.md5,
    sha1: value.sha1,
  };
}

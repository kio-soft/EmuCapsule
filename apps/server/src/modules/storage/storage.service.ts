import type { Readable } from "node:stream";

export type StorageNamespace = "roms" | "media";

export interface Checksums {
  size: number;
  crc32: string;
  md5: string;
  sha1: string;
}

export interface StagedObject extends Checksums {
  readonly stagingId: string;
}

export interface StoredObject extends Checksums {
  storageKey: string;
  deduplicated: boolean;
}

export interface ByteRange {
  /** Inclusive start. */
  start: number;
  /** Inclusive end. */
  end: number;
}

export type StorageInput = Buffer | Readable;

export abstract class StorageService {
  /** 接收流并计算校验和，暂存的内容尚未进入正式存储。 */
  abstract stage(input: StorageInput): Promise<StagedObject>;
  abstract commit(
    staged: StagedObject,
    namespace: StorageNamespace,
  ): Promise<StoredObject>;
  abstract discard(staged: StagedObject): Promise<void>;
  abstract readStaged(staged: StagedObject, length: number): Promise<Buffer>;

  abstract write(
    input: StorageInput,
    namespace: StorageNamespace,
  ): Promise<StoredObject>;
  abstract writeAt(key: string, input: StorageInput): Promise<Checksums>;
  abstract read(key: string, range?: ByteRange): Promise<Readable>;
  abstract delete(key: string): Promise<void>;
  abstract exists(key: string): Promise<boolean>;
  abstract size(key: string): Promise<number>;
  abstract check(): Promise<void>;
}

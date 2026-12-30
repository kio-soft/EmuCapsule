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

/** 写在 ROM 目录里的单文件网盘链接。 */
export interface StoredCloudLink {
  provider: string;
  url: string;
  password: string | null;
  isPrimary: boolean;
  note: string | null;
}

/** `rom-paths.json` 里一条扫描到的 ROM 路径。zip 内文件的 `path` 指向压缩包。 */
export interface RomPathRecord {
  path: string;
  fileName: string;
  archive?: "zip";
}

/** 已打开、可按范围读取的 ROM 字节。zip 内文件会先解到临时目录，读完后应 `dispose`。 */
export interface OpenedRomFile {
  size: number;
  read(range?: ByteRange): Promise<Readable>;
  dispose(): Promise<void>;
}

export type StorageInput = Buffer | Readable;

export function isLegacyRomKey(key: string): boolean {
  const match = /^roms\/([a-f0-9]{2})\/([a-f0-9]{40})$/.exec(key);
  return Boolean(match && match[2]!.startsWith(match[1]!));
}

/** 取原文件名的扩展名（含点，小写）；没有合法扩展名时返回空字符串。 */
export function romExtension(fileName: string | undefined): string {
  const match = /[^.]\.([A-Za-z0-9]{1,10})$/.exec((fileName ?? "").trim());
  return match ? `.${match[1]!.toLowerCase()}` : "";
}

export function isMd5RomKey(key: string): boolean {
  const match = /^roms\/([a-f0-9]{2})\/([a-f0-9]{32})\/([a-f0-9]{32})(\.[a-z0-9]{1,10})?$/.exec(key);
  return Boolean(match && match[2] === match[3] && match[2]!.startsWith(match[1]!));
}

/** 需要迁移的 ROM 存储键：以 SHA-1 命名的旧布局，或缺少扩展名的 MD5 文件。 */
export function needsRomMigration(key: string, fileName?: string): boolean {
  const parts = key.split("/");
  if ((parts.length === 3 || parts.length === 4) && isLegacyRomKey(parts.slice(0, 3).join("/"))) {
    return true;
  }
  return isMd5RomKey(key) && parts[3] === parts[2] && romExtension(fileName) !== "";
}

export function romStorageKey(md5: string, fileName?: string): string {
  return `roms/${md5.slice(0, 2)}/${md5}/${md5}${romExtension(fileName)}`;
}

export abstract class StorageService {
  /** 接收流并计算校验和，暂存的内容尚未进入正式存储。 */
  abstract stage(input: StorageInput): Promise<StagedObject>;
  /** ROM 以 MD5 加原扩展名命名并放进 MD5 目录，新的 fileName 追加到目录内的文件名列表中。 */
  abstract commit(
    staged: StagedObject,
    namespace: StorageNamespace,
    fileName?: string,
  ): Promise<StoredObject>;
  abstract discard(staged: StagedObject): Promise<void>;
  abstract readStaged(staged: StagedObject, length: number): Promise<Buffer>;

  abstract write(
    input: StorageInput,
    namespace: StorageNamespace,
    fileName?: string,
  ): Promise<StoredObject>;
  /** 把旧布局的 ROM 文件迁到 MD5 目录下并以 MD5 加扩展名命名，返回新的存储键。文件不存在时返回 null。 */
  abstract migrateLegacyRom(
    key: string,
    fileName: string,
    known: Partial<Checksums>,
  ): Promise<string | null>;
  /** 把各 ROM 目录里旧的校验清单、文件名和网盘链接合并到仓库根目录的 `roms.json`。 */
  abstract migrateRomCatalog(): Promise<number>;
  /** 把尚未记录的文件名追加到仓库目录的 ROM 清单，并确保校验信息完整。没有仓库副本时按 MD5 更新已有条目，或在校验和齐全时追加条目。 */
  abstract recordRomFileNames(
    key: string,
    fileNames: string[],
    known?: Partial<Checksums>,
  ): Promise<void>;
  /** 一次写入多份 ROM 的文件名和校验信息，避免逐条重写清单。 */
  abstract recordRomCatalog(
    entries: Array<{ key: string; fileNames: string[]; known?: Partial<Checksums> }>,
  ): Promise<void>;
  /**
   * 按 MD5 追加或更新 `roms.json`。不要求仓库里已有 ROM 文件。
   * MD5 已存在且 SHA-1 或大小不同时不改目录，返回 false。
   */
  abstract recordRomCatalogByMd5(
    md5: string,
    checksums: Checksums,
    fileNames: string[],
  ): Promise<boolean>;
  /** 读取 ROM 目录中记录过的全部文件名。 */
  abstract readRomFileNames(key: string): Promise<string[]>;
  /** 按 MD5 读取 `roms.json` 中记录过的文件名。没有条目时返回空列表。 */
  abstract readRomFileNamesByMd5(md5: string): Promise<string[]>;
  /** 返回 `roms.json` 中有文件名包含该关键字的 MD5，忽略大小写。 */
  abstract findRomMd5sByFileName(keyword: string): Promise<string[]>;
  /** `roms.json` 里是否已有该 MD5 的目录条目。 */
  abstract hasRomCatalog(md5: string): Promise<boolean>;
  /**
   * 按 MD5 追加文件名。不要求仓库里已有 ROM 文件。
   * 没有目录条目且校验和不完整时不写。
   */
  abstract recordRomFileNamesByMd5(
    md5: string,
    fileNames: string[],
    known?: Partial<Checksums>,
  ): Promise<void>;
  /** 从 ROM 目录的文件名列表中移除一个文件名。 */
  abstract removeRomFileName(key: string, fileName: string): Promise<void>;
  /** 按 MD5 从 `roms.json` 的文件名列表中移除一个文件名。 */
  abstract removeRomFileNameByMd5(md5: string, fileName: string): Promise<void>;
  /** 把该 ROM 对应的网盘链接写入仓库清单。已有目录条目时不要求仓库副本。 */
  abstract writeRomCloudLinks(key: string, links: StoredCloudLink[]): Promise<void>;
  /** 一次写入多份 ROM 的网盘链接。 */
  abstract writeRomCloudLinkCatalog(
    entries: Array<{ key: string; links: StoredCloudLink[] }>,
  ): Promise<void>;
  /** 按 MD5 写入网盘链接。目录中还没有该 MD5 时不写。 */
  abstract writeRomCloudLinksByMd5(md5: string, links: StoredCloudLink[]): Promise<void>;
  /** 读取 ROM 目录中保存的网盘链接。没有条目时返回空列表。 */
  abstract readRomCloudLinks(key: string): Promise<StoredCloudLink[]>;
  /** 按 MD5 读取 `roms.json` 中保存的网盘链接。没有条目时返回空列表。 */
  abstract readRomCloudLinksByMd5(md5: string): Promise<StoredCloudLink[]>;
  /** 读取某个 MD5 在 `rom-paths.json` 中记录的扫描路径。没有记录时返回空列表。 */
  abstract readRomPaths(md5: string): Promise<RomPathRecord[]>;
  /**
   * 把扫描到的路径并入 `rom-paths.json`。
   * 同一 MD5 下去重相同的 path 与 fileName；写入后去掉已经找不到文件的路径。
   * `prune` 为 false 时跳过清理，供扫描途中分批写入。
   */
  abstract recordRomPaths(
    entries: Array<{ md5: string; paths: RomPathRecord[] }>,
    options?: { prune?: boolean },
  ): Promise<void>;
  /** 去掉路径索引里已经找不到文件的路径。仍存在的路径保留。 */
  abstract pruneRomPaths(): Promise<void>;
  /** 路径索引里是否至少有一条仍存在的扫描路径。 */
  abstract hasExistingRomPath(md5: string): Promise<boolean>;
  /** 返回该 MD5 索引里第一条仍存在的路径。没有时返回 null。 */
  abstract firstExistingRomPath(md5: string): Promise<RomPathRecord | null>;
  /**
   * 打开一条扫描路径上的 ROM 字节。普通文件直接读取；
   * zip 按记录的包内文件名解压后打开。
   */
  abstract openScannedRom(record: RomPathRecord): Promise<OpenedRomFile>;
  /** 删除某个 MD5 在路径索引中的全部条目。 */
  abstract removeRomPaths(md5: string): Promise<void>;
  abstract writeAt(key: string, input: StorageInput): Promise<Checksums>;
  abstract read(key: string, range?: ByteRange): Promise<Readable>;
  abstract delete(key: string): Promise<void>;
  abstract exists(key: string): Promise<boolean>;
  /** 扫描游戏仓库里的 ROM 文件，返回当前存在的存储键。只留下元数据、没有 ROM 本体的目录不会列入。 */
  abstract listRomFiles(): Promise<string[]>;
  abstract size(key: string): Promise<number>;
  abstract check(): Promise<void>;
  /** 当前游戏仓库目录的绝对路径。 */
  abstract libraryDirectory(): string;
  /** 直接改用已有的仓库目录，不移动文件。 */
  abstract useLibrary(directory: string): void;
  /** 把仓库文件迁到新目录，并改用该目录。 */
  abstract relocateLibrary(directory: string): Promise<void>;
}

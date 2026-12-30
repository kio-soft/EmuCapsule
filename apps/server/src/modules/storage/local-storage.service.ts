import { createHash, randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { ApiError } from "../../common/errors";
import { collectPayloadFiles } from "../cloud-link/archive";
import {
  isLegacyRomKey,
  isMd5RomKey,
  needsRomMigration,
  romStorageKey,
  StorageService,
  type ByteRange,
  type Checksums,
  type OpenedRomFile,
  type RomPathRecord,
  type StagedObject,
  type StorageInput,
  type StorageNamespace,
  type StoredCloudLink,
  type StoredObject,
} from "./storage.service";

const SCANNED_EXTRACT_LIMIT = Number.MAX_SAFE_INTEGER;
/** 清理路径索引时同时检查的文件数。 */
const PRUNE_CONCURRENCY = 8;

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

/** 游戏仓库根目录里集中记录 ROM 校验和、文件名和网盘链接的文件。 */
export const ROM_CATALOG = "roms.json";
/** 游戏仓库根目录里记录 ROM MD5 与扫描路径对照的文件。 */
export const ROM_PATHS = "rom-paths.json";
/** 旧布局：ROM 目录内记录校验和的文件。 */
export const ROM_MANIFEST = "checksums.json";
/** 旧布局：ROM 目录内记录对应文件名的文件，每行一个。 */
export const ROM_FILE_NAMES = "filenames.txt";
/** 旧布局：ROM 目录内记录单文件网盘链接的文件。 */
export const ROM_CLOUD_LINKS = "cloud-links.json";

export type RomManifest = Checksums;
type StoredManifest = Partial<RomManifest> & { fileName?: unknown };

interface RomCatalogEntry {
  crc32?: string;
  md5?: string;
  sha1?: string;
  size?: number;
  fileNames: string[];
  cloudLinks: StoredCloudLink[];
}

type RomCatalog = Record<string, RomCatalogEntry>;
type RomPathIndex = Record<string, RomPathRecord[]>;

/** 兼容尚未迁移、仍以原文件名存放的 ROM 存储键。 */
function isRomFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name === name.trim() &&
    !name.endsWith(".") &&
    !/[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) &&
    name.toLowerCase() !== ROM_MANIFEST &&
    name.toLowerCase() !== ROM_CLOUD_LINKS
  );
}

function isRomDirectory(parts: string[]): boolean {
  return (
    parts.length === 4 &&
    (isMd5RomKey(parts.join("/")) || isLegacyRomKey(parts.slice(0, 3).join("/")))
  );
}

/** 清理空目录。目录被占用（如资源管理器正打开）时保留，不影响文件操作本身。 */
async function removeEmptyDir(directory: string): Promise<void> {
  await fs.rmdir(directory).catch(() => undefined);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export class LocalStorageService extends StorageService {
  private root: string;
  private temp: string;
  private chain: Promise<void> = Promise.resolve();
  private catalog: RomCatalog | null = null;
  private pathIndex: RomPathIndex | null = null;

  constructor(root: string) {
    super();
    this.root = path.resolve(root);
    this.temp = path.join(this.root, ".tmp");
  }

  libraryDirectory(): string {
    return this.root;
  }

  useLibrary(directory: string): void {
    this.root = path.resolve(directory);
    this.temp = path.join(this.root, ".tmp");
    this.catalog = null;
    this.pathIndex = null;
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const run = this.chain.then(action, action);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async relocateLibrary(directory: string): Promise<void> {
    await this.exclusive(() => this.moveLibrary(directory));
  }

  private async moveLibrary(directory: string): Promise<void> {
    const next = path.resolve(directory);
    if (next === this.root) return;
    const relative = path.relative(this.root, next);
    const reverse = path.relative(next, this.root);
    if (
      (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) ||
      (reverse && !reverse.startsWith("..") && !path.isAbsolute(reverse))
    ) {
      throw new ApiError(422, "LIBRARY_DIR_NESTED", "新的游戏仓库目录不能位于当前目录内部，也不能包含当前目录");
    }
    await fs.mkdir(next, { recursive: true });
    const existing = await fs.readdir(next);
    if (existing.length > 0) {
      throw new ApiError(422, "LIBRARY_DIR_NOT_EMPTY", "新的游戏仓库目录必须是空目录");
    }
    await fs.access(next, constants.R_OK | constants.W_OK);

    const moved: string[] = [];
    try {
      const entries = await fs.readdir(this.root).catch((error: unknown) => {
        if (errorCode(error) === "ENOENT") return [] as string[];
        throw error;
      });
      for (const name of entries) {
        await moveEntry(path.join(this.root, name), path.join(next, name));
        moved.push(name);
      }
    } catch (error) {
      for (const name of moved.reverse()) {
        await moveEntry(path.join(next, name), path.join(this.root, name)).catch(() => undefined);
      }
      throw error;
    }

    this.root = next;
    this.temp = path.join(this.root, ".tmp");
    this.catalog = null;
    this.pathIndex = null;
    await this.migrateRomCatalogNow();
  }

  private resolve(key: string): string {
    const parts = key.split("/");
    const romFile = isRomDirectory(parts);
    if (
      parts.length === 0 ||
      parts.some((part, index) =>
        romFile && index === 3
          ? !isRomFileName(part)
          : !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) || part.endsWith("."),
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

  stage(input: StorageInput): Promise<StagedObject> {
    return this.exclusive(() => this.stageNow(input));
  }

  private async stageNow(input: StorageInput): Promise<StagedObject> {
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

  commit(
    staged: StagedObject,
    namespace: StorageNamespace,
    fileName?: string,
  ): Promise<StoredObject> {
    return this.exclusive(() => this.commitNow(staged, namespace, fileName));
  }

  private async commitNow(
    staged: StagedObject,
    namespace: StorageNamespace,
    fileName?: string,
  ): Promise<StoredObject> {
    const source = this.tempPath(staged);
    if (namespace === "roms") {
      const legacy = await this.findLegacyRom(staged.sha1);
      // 尚未迁移的旧版 ROM 文件继续沿用原存储键，避免数据库里的引用失效。
      if (legacy) {
        await fs.rm(source, { force: true });
        return { ...checksums(staged), storageKey: legacy, deduplicated: true };
      }
      const existing = await this.findMd5Rom(staged.md5);
      const key = existing ?? romStorageKey(staged.md5, fileName);
      const destination = this.resolve(key);
      const names = fileName ? [fileName] : [];
      if (existing) {
        await this.ensureSameRom(destination, staged);
        await this.syncRomMetadata(staged.md5, names, checksums(staged));
        await fs.rm(source, { force: true });
        return { ...checksums(staged), storageKey: key, deduplicated: true };
      }
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await this.syncRomMetadata(staged.md5, names, checksums(staged));
      await fs.rename(source, destination);
      return { ...checksums(staged), storageKey: key, deduplicated: false };
    }

    const storageKey = `${namespace}/${staged.sha1.slice(0, 2)}/${staged.sha1}`;
    const target = this.resolve(storageKey);
    await fs.mkdir(path.dirname(target), { recursive: true });

    if (await this.existsNow(storageKey)) {
      await fs.rm(this.tempPath(staged), { force: true });
      return { ...checksums(staged), storageKey, deduplicated: true };
    }
    await fs.rename(source, target);
    return { ...checksums(staged), storageKey, deduplicated: false };
  }

  discard(staged: StagedObject): Promise<void> {
    return this.exclusive(() => fs.rm(this.tempPath(staged), { force: true }));
  }

  readStaged(staged: StagedObject, length: number): Promise<Buffer> {
    return this.exclusive(() => this.readStagedNow(staged, length));
  }

  private async readStagedNow(staged: StagedObject, length: number): Promise<Buffer> {
    const handle = await fs.open(this.tempPath(staged), "r");
    try {
      const buffer = Buffer.alloc(Math.min(length, staged.size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  private async findRomFile(directory: string): Promise<string | null> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    const name = path.basename(directory);
    const files = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          isRomFileName(entry.name) &&
          !(name.length === 32 && entry.name.toLowerCase() === ROM_FILE_NAMES) &&
          entry.name.toLowerCase() !== ROM_CLOUD_LINKS,
      )
      .map((entry) => entry.name)
      .sort();
    return files.includes(name) ? name : (files[0] ?? null);
  }

  private async findMd5Rom(md5: string): Promise<string | null> {
    const directoryKey = `roms/${md5.slice(0, 2)}/${md5}`;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(this.resolve(directoryKey), { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    const keys = entries
      .filter((entry) => entry.isFile())
      .map((entry) => `${directoryKey}/${entry.name}`)
      .filter(isMd5RomKey)
      .sort();
    return keys.find((key) => key.includes(".")) ?? keys[0] ?? null;
  }

  private async findLegacyRom(sha1: string): Promise<string | null> {
    const key = `roms/${sha1.slice(0, 2)}/${sha1}`;
    if (await this.existsNow(key)) return key;
    const file = await this.findRomFile(this.resolve(key));
    return file ? `${key}/${file}` : null;
  }

  private md5FromKey(key: string): string | null {
    if (!isMd5RomKey(key)) return null;
    return key.split("/")[2] ?? null;
  }

  private catalogFile(): string {
    return path.join(this.root, ROM_CATALOG);
  }

  private pathIndexFile(): string {
    return path.join(this.root, ROM_PATHS);
  }

  private isMd5(value: string): boolean {
    return /^[a-f0-9]{32}$/.test(value);
  }

  private emptyEntry(md5: string): RomCatalogEntry {
    return { md5, fileNames: [], cloudLinks: [] };
  }

  private normalizeCloudLinks(value: unknown): StoredCloudLink[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const link = item as Partial<StoredCloudLink>;
      if (typeof link.provider !== "string" || typeof link.url !== "string") return [];
      return [
        {
          provider: link.provider,
          url: link.url,
          password: typeof link.password === "string" ? link.password : null,
          isPrimary: link.isPrimary === true,
          note: typeof link.note === "string" ? link.note : null,
        },
      ];
    });
  }

  private normalizeEntry(md5: string, value: unknown): RomCatalogEntry {
    const entry = value && typeof value === "object" ? (value as Partial<RomCatalogEntry> & { fileName?: unknown }) : {};
    const fileNames = Array.isArray(entry.fileNames)
      ? entry.fileNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
      : [];
    if (typeof entry.fileName === "string" && entry.fileName.trim() && !fileNames.includes(entry.fileName)) {
      fileNames.unshift(entry.fileName);
    }
    return {
      crc32: typeof entry.crc32 === "string" ? entry.crc32 : undefined,
      md5,
      sha1: typeof entry.sha1 === "string" ? entry.sha1 : undefined,
      size: typeof entry.size === "number" ? entry.size : undefined,
      fileNames: [...new Set(fileNames)],
      cloudLinks: this.normalizeCloudLinks(entry.cloudLinks),
    };
  }

  private async loadCatalog(): Promise<RomCatalog> {
    if (this.catalog) return this.catalog;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.catalogFile(), "utf8"));
      const catalog: RomCatalog = {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [md5, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!/^[a-f0-9]{32}$/.test(md5)) continue;
          catalog[md5] = this.normalizeEntry(md5, value);
        }
      }
      this.catalog = catalog;
      return catalog;
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        this.catalog = {};
        return this.catalog;
      }
      throw error;
    }
  }

  private async saveCatalog(catalog: RomCatalog): Promise<void> {
    const ordered: RomCatalog = {};
    for (const md5 of Object.keys(catalog).sort()) {
      ordered[md5] = this.normalizeEntry(md5, catalog[md5]);
    }
    await fs.mkdir(this.root, { recursive: true });
    await fs.mkdir(this.temp, { recursive: true });
    const temp = path.join(this.temp, randomUUID());
    try {
      await fs.writeFile(temp, `${JSON.stringify(ordered, null, 2)}\n`, { flag: "wx" });
      await replaceFile(temp, this.catalogFile());
      this.catalog = ordered;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  private async readSidecarManifest(directory: string): Promise<StoredManifest | null> {
    try {
      const manifest: unknown = JSON.parse(
        await fs.readFile(path.join(directory, ROM_MANIFEST), "utf8"),
      );
      return manifest && typeof manifest === "object" ? (manifest as StoredManifest) : null;
    } catch {
      return null;
    }
  }

  private async readManifest(md5: string, directory?: string): Promise<StoredManifest | null> {
    const catalog = await this.loadCatalog();
    const entry = catalog[md5];
    if (entry && (entry.crc32 || entry.sha1 || typeof entry.size === "number")) {
      return {
        crc32: entry.crc32,
        md5: entry.md5,
        sha1: entry.sha1,
        size: entry.size,
      };
    }
    return directory ? this.readSidecarManifest(directory) : null;
  }

  /** MD5 相同但内容不同时拒绝复用，避免把两份文件当成同一份。 */
  private async ensureSameRom(file: string, expected: Checksums): Promise<void> {
    const directory = path.dirname(file);
    const md5 = path.basename(directory);
    const manifest = await this.readManifest(md5, directory);
    const actual =
      typeof manifest?.sha1 === "string" && typeof manifest.size === "number"
        ? { sha1: manifest.sha1, size: manifest.size }
        : await hashFile(file);
    if (actual.sha1 !== expected.sha1 || actual.size !== expected.size) {
      throw new ApiError(409, "STORAGE_MD5_CONFLICT", "已有 MD5 相同但内容不同的 ROM 文件");
    }
  }

  recordRomFileNames(
    key: string,
    fileNames: string[],
    known: Partial<Checksums> = {},
  ): Promise<void> {
    return this.exclusive(async () => {
      const md5 = this.md5FromKey(key);
      if (!md5) return;
      await this.recordRomFileNamesNow(md5, fileNames, known, (await this.existsNow(key)) ? key : null);
    });
  }

  recordRomCatalogByMd5(md5: string, value: Checksums, fileNames: string[]): Promise<boolean> {
    return this.exclusive(() => this.recordRomCatalogByMd5Now(md5, value, fileNames));
  }

  private async recordRomCatalogByMd5Now(
    md5: string,
    value: Checksums,
    fileNames: string[],
  ): Promise<boolean> {
    if (!this.isMd5(md5) || value.md5 !== md5) return false;
    const catalog = await this.loadCatalog();
    const current = catalog[md5];
    if (
      current &&
      ((typeof current.sha1 === "string" && current.sha1 !== value.sha1) ||
        (typeof current.size === "number" && current.size !== value.size))
    ) {
      return false;
    }
    await this.syncRomMetadata(md5, fileNames, checksums(value));
    return true;
  }

  private async recordRomFileNamesNow(
    md5: string,
    fileNames: string[],
    known: Partial<Checksums>,
    key: string | null,
  ): Promise<void> {
    const file = key ? this.resolve(key) : null;
    const manifest = await this.readManifest(md5, file ? path.dirname(file) : undefined);
    const complete = (value: Partial<Checksums> | null): value is Checksums =>
      Boolean(value?.crc32 && value.sha1 && value.md5 === md5 && typeof value.size === "number");
    const knownValue = { ...known, md5: known.md5 ?? md5 };
    const value = complete(manifest)
      ? checksums(manifest)
      : complete(knownValue)
        ? checksums(knownValue)
        : file
          ? await hashFile(file)
          : null;
    if (!value) return;
    await this.syncRomMetadata(md5, fileNames, value);
  }

  recordRomCatalog(
    entries: Array<{ key: string; fileNames: string[]; known?: Partial<Checksums> }>,
  ): Promise<void> {
    return this.exclusive(async () => {
      const catalog = await this.loadCatalog();
      let changed = false;
      for (const entry of entries) {
        if (!isMd5RomKey(entry.key) || !(await this.existsNow(entry.key))) continue;
        const file = this.resolve(entry.key);
        const md5 = this.md5FromKey(entry.key)!;
        const manifest = catalog[md5] ?? (await this.readManifest(md5, path.dirname(file)));
        const complete = (value: Partial<Checksums> | StoredManifest | null): value is Checksums =>
          Boolean(value?.crc32 && value.sha1 && (!value.md5 || value.md5 === md5) && typeof value.size === "number");
        const known = entry.known ?? {};
        const value = complete(manifest)
          ? checksums({ ...manifest, md5 })
          : complete(known)
            ? checksums({ ...known, md5 } as Checksums)
            : await hashFile(file);
        const current = catalog[md5] ?? this.emptyEntry(md5);
        const fileNames = this.mergeFileNames(current.fileNames, entry.fileNames);
        if (
          current.crc32 === value.crc32 &&
          current.sha1 === value.sha1 &&
          current.size === value.size &&
          fileNames.length === current.fileNames.length
        ) {
          continue;
        }
        catalog[md5] = {
          crc32: value.crc32,
          md5: value.md5,
          sha1: value.sha1,
          size: value.size,
          fileNames,
          cloudLinks: current.cloudLinks,
        };
        changed = true;
      }
      if (changed) await this.saveCatalog(catalog);
    });
  }

  private mergeFileNames(current: string[], fileNames: string[]): string[] {
    const names = [...current];
    const seen = new Set(current);
    for (const raw of fileNames) {
      const name = raw.replace(/[\r\n]+/g, " ").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    return names;
  }

  private async syncRomMetadata(
    md5: string,
    fileNames: string[],
    value: Checksums,
  ): Promise<void> {
    const catalog = await this.loadCatalog();
    const current = catalog[md5] ?? this.emptyEntry(md5);
    catalog[md5] = {
      crc32: value.crc32,
      md5: value.md5,
      sha1: value.sha1,
      size: value.size,
      fileNames: this.mergeFileNames(current.fileNames, fileNames),
      cloudLinks: current.cloudLinks,
    };
    await this.saveCatalog(catalog);
  }

  readRomFileNames(key: string): Promise<string[]> {
    return this.readRomFileNamesByMd5(this.md5FromKey(key) ?? "");
  }

  readRomFileNamesByMd5(md5: string): Promise<string[]> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return [];
      const catalog = await this.loadCatalog();
      return [...(catalog[md5]?.fileNames ?? [])];
    });
  }

  findRomMd5sByFileName(keyword: string): Promise<string[]> {
    return this.exclusive(async () => {
      const needle = keyword.toLowerCase();
      if (!needle) return [];
      const catalog = await this.loadCatalog();
      return Object.keys(catalog).filter((md5) =>
        catalog[md5]!.fileNames.some((name) => name.toLowerCase().includes(needle)),
      );
    });
  }

  hasRomCatalog(md5: string): Promise<boolean> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return false;
      const catalog = await this.loadCatalog();
      return Boolean(catalog[md5]);
    });
  }

  recordRomFileNamesByMd5(
    md5: string,
    fileNames: string[],
    known: Partial<Checksums> = {},
  ): Promise<void> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return;
      await this.recordRomFileNamesNow(md5, fileNames, known, null);
    });
  }

  removeRomFileName(key: string, fileName: string): Promise<void> {
    return this.removeRomFileNameByMd5(this.md5FromKey(key) ?? "", fileName);
  }

  removeRomFileNameByMd5(md5: string, fileName: string): Promise<void> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return;
      const catalog = await this.loadCatalog();
      const current = catalog[md5];
      if (!current) return;
      const kept = current.fileNames.filter((name) => name !== fileName);
      if (kept.length === current.fileNames.length) return;
      catalog[md5] = { ...current, fileNames: kept };
      await this.saveCatalog(catalog);
    });
  }

  writeRomCloudLinks(key: string, links: StoredCloudLink[]): Promise<void> {
    return this.writeRomCloudLinkCatalog([{ key, links }]);
  }

  writeRomCloudLinkCatalog(
    entries: Array<{ key: string; links: StoredCloudLink[] }>,
  ): Promise<void> {
    return this.exclusive(async () => {
      const catalog = await this.loadCatalog();
      let changed = false;
      for (const entry of entries) {
        const md5 = this.md5FromKey(entry.key);
        if (!md5) continue;
        const hasFile = await this.existsNow(entry.key);
        if (!hasFile && !catalog[md5]) continue;
        if (this.applyCloudLinks(catalog, md5, entry.links)) changed = true;
      }
      if (changed) await this.saveCatalog(catalog);
    });
  }

  writeRomCloudLinksByMd5(md5: string, links: StoredCloudLink[]): Promise<void> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return;
      const catalog = await this.loadCatalog();
      if (!catalog[md5]) return;
      if (this.applyCloudLinks(catalog, md5, links)) await this.saveCatalog(catalog);
    });
  }

  private applyCloudLinks(catalog: RomCatalog, md5: string, links: StoredCloudLink[]): boolean {
    const current = catalog[md5] ?? this.emptyEntry(md5);
    const cloudLinks = this.normalizeCloudLinks(links);
    if (JSON.stringify(current.cloudLinks) === JSON.stringify(cloudLinks) && catalog[md5]) {
      return false;
    }
    catalog[md5] = { ...current, cloudLinks };
    return true;
  }

  readRomCloudLinks(key: string): Promise<StoredCloudLink[]> {
    return this.readRomCloudLinksByMd5(this.md5FromKey(key) ?? "");
  }

  readRomCloudLinksByMd5(md5: string): Promise<StoredCloudLink[]> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return [];
      const catalog = await this.loadCatalog();
      return [...(catalog[md5]?.cloudLinks ?? [])];
    });
  }

  readRomPaths(md5: string): Promise<RomPathRecord[]> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return [];
      const index = await this.loadPathIndex();
      return (index[md5] ?? []).map((record) => ({ ...record }));
    });
  }

  recordRomPaths(
    entries: Array<{ md5: string; paths: RomPathRecord[] }>,
    options: { prune?: boolean } = {},
  ): Promise<void> {
    return this.exclusive(async () => {
      const index = await this.loadPathIndex();
      for (const entry of entries) {
        if (!this.isMd5(entry.md5)) continue;
        index[entry.md5] = this.mergePathRecords(index[entry.md5] ?? [], entry.paths);
      }
      if (options.prune !== false) await this.prunePathIndex(index);
      await this.savePathIndex(index);
    });
  }

  pruneRomPaths(): Promise<void> {
    return this.exclusive(async () => {
      const index = await this.loadPathIndex();
      if (await this.prunePathIndex(index)) await this.savePathIndex(index);
    });
  }

  async hasExistingRomPath(md5: string): Promise<boolean> {
    return Boolean(await this.firstExistingRomPath(md5));
  }

  /** 扫描路径可能在网络盘上，检查文件时不占用队列，多个检查可以同时进行。 */
  async firstExistingRomPath(md5: string): Promise<RomPathRecord | null> {
    for (const record of await this.readRomPaths(md5)) {
      if (await this.scannedFileExists(record.path)) return record;
    }
    return null;
  }

  openScannedRom(record: RomPathRecord): Promise<OpenedRomFile> {
    return this.openScannedRomNow(record);
  }

  removeRomPaths(md5: string): Promise<void> {
    return this.exclusive(async () => {
      if (!this.isMd5(md5)) return;
      const index = await this.loadPathIndex();
      if (!index[md5]) return;
      delete index[md5];
      await this.savePathIndex(index);
    });
  }

  private async openScannedRomNow(record: RomPathRecord): Promise<OpenedRomFile> {
    const normalized = this.normalizePathRecord(record);
    if (!normalized || !(await this.scannedFileExists(normalized.path))) {
      throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
    }
    if (normalized.archive !== "zip") {
      return this.openAbsoluteFile(normalized.path);
    }
    await fs.mkdir(this.temp, { recursive: true });
    const workDir = await fs.mkdtemp(path.join(this.temp, "rom-read-"));
    try {
      const payload = await collectPayloadFiles(
        normalized.path,
        path.basename(normalized.path),
        workDir,
        SCANNED_EXTRACT_LIMIT,
      );
      const inner = payload.files.find((file) => file.fileName === normalized.fileName);
      if (!inner) {
        throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
      }
      const opened = await this.openAbsoluteFile(inner.path);
      return {
        size: opened.size,
        read: opened.read,
        dispose: async () => {
          await opened.dispose();
          await fs.rm(workDir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      await fs.rm(workDir, { recursive: true, force: true });
      if (error instanceof ApiError && error.getStatus() === 404) throw error;
      throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
    }
  }

  private async openAbsoluteFile(filePath: string): Promise<OpenedRomFile> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(filePath, "r");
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
      await handle.close();
      return {
        size: stat.size,
        read: async (range) => {
          const next = await fs.open(filePath, "r");
          return next.createReadStream(range ? { start: range.start, end: range.end } : undefined);
        },
        dispose: async () => undefined,
      };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  private normalizePathRecord(value: unknown): RomPathRecord | null {
    if (!value || typeof value !== "object") return null;
    const record = value as Partial<RomPathRecord>;
    if (typeof record.path !== "string" || typeof record.fileName !== "string") return null;
    const filePath = record.path.trim();
    const fileName = record.fileName.replace(/[\r\n]+/g, " ").trim();
    if (!filePath || !fileName || !path.isAbsolute(filePath)) return null;
    return record.archive === "zip"
      ? { path: filePath, fileName, archive: "zip" }
      : { path: filePath, fileName };
  }

  private mergePathRecords(current: RomPathRecord[], incoming: RomPathRecord[]): RomPathRecord[] {
    const merged = new Map<string, RomPathRecord>();
    for (const raw of [...current, ...incoming]) {
      const record = this.normalizePathRecord(raw);
      if (!record) continue;
      const key = `${record.path}\0${record.fileName}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, record);
        continue;
      }
      if (record.archive === "zip") existing.archive = "zip";
    }
    return [...merged.values()].sort(
      (a, b) => a.path.localeCompare(b.path) || a.fileName.localeCompare(b.fileName),
    );
  }

  private async loadPathIndex(): Promise<RomPathIndex> {
    if (this.pathIndex) return this.pathIndex;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.pathIndexFile(), "utf8"));
      const index: RomPathIndex = {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [md5, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!this.isMd5(md5) || !Array.isArray(value)) continue;
          index[md5] = this.mergePathRecords([], value as RomPathRecord[]);
        }
      }
      this.pathIndex = index;
      return index;
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        this.pathIndex = {};
        return this.pathIndex;
      }
      throw error;
    }
  }

  private async savePathIndex(index: RomPathIndex): Promise<void> {
    const ordered: RomPathIndex = {};
    for (const md5 of Object.keys(index).sort()) {
      const records = this.mergePathRecords([], index[md5] ?? []);
      if (records.length === 0) continue;
      ordered[md5] = records;
    }
    await fs.mkdir(this.root, { recursive: true });
    await fs.mkdir(this.temp, { recursive: true });
    const temp = path.join(this.temp, randomUUID());
    try {
      await fs.writeFile(temp, `${JSON.stringify(ordered, null, 2)}\n`, { flag: "wx" });
      await replaceFile(temp, this.pathIndexFile());
      this.pathIndex = ordered;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  private async prunePathIndex(index: RomPathIndex): Promise<boolean> {
    const pending = [...new Set(Object.values(index).flatMap((records) => records.map((r) => r.path)))];
    const present = new Set<string>();
    const check = async (): Promise<void> => {
      for (let filePath = pending.pop(); filePath !== undefined; filePath = pending.pop()) {
        if (await this.scannedFileExists(filePath)) present.add(filePath);
      }
    };
    await Promise.all(Array.from({ length: PRUNE_CONCURRENCY }, check));

    let changed = false;
    for (const md5 of Object.keys(index)) {
      const current = index[md5] ?? [];
      const kept = current.filter((record) => present.has(record.path));
      if (kept.length !== current.length) changed = true;
      if (kept.length === 0) delete index[md5];
      else index[md5] = kept;
    }
    return changed;
  }

  private async scannedFileExists(filePath: string): Promise<boolean> {
    try {
      return (await fs.stat(filePath)).isFile();
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }

  migrateRomCatalog(): Promise<number> {
    return this.exclusive(() => this.migrateRomCatalogNow());
  }

  private async migrateRomCatalogNow(): Promise<number> {
    const catalog = await this.loadCatalog();
    const root = path.join(this.root, "roms");
    let collected = 0;
    let changed = false;
    const shards = await fs.readdir(root, { withFileTypes: true }).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    });
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardPath = path.join(root, shard.name);
      const entries = await fs.readdir(shardPath, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
        const md5 = entry.name;
        const directory = path.join(shardPath, md5);
        const sidecarManifest = await this.readSidecarManifest(directory);
        const sidecarNames = await fs
          .readFile(path.join(directory, ROM_FILE_NAMES), "utf8")
          .then((content) => content.split(/\r?\n/).filter(Boolean))
          .catch((error: unknown) => {
            if (errorCode(error) === "ENOENT") return [] as string[];
            throw error;
          });
        const sidecarLinks = await fs
          .readFile(path.join(directory, ROM_CLOUD_LINKS), "utf8")
          .then((content) => this.normalizeCloudLinks(JSON.parse(content) as unknown))
          .catch((error: unknown) => {
            if (errorCode(error) === "ENOENT") return [] as StoredCloudLink[];
            throw error;
          });
        const hadSidecar =
          sidecarManifest !== null ||
          sidecarNames.length > 0 ||
          (await fs
            .stat(path.join(directory, ROM_CLOUD_LINKS))
            .then(() => true)
            .catch(() => false));
        if (!hadSidecar) continue;

        const current = catalog[md5] ?? this.emptyEntry(md5);
        const names = this.mergeFileNames(current.fileNames, [
          ...(typeof sidecarManifest?.fileName === "string" ? [sidecarManifest.fileName] : []),
          ...sidecarNames,
        ]);
        catalog[md5] = {
          crc32: current.crc32 ?? (typeof sidecarManifest?.crc32 === "string" ? sidecarManifest.crc32 : undefined),
          md5,
          sha1: current.sha1 ?? (typeof sidecarManifest?.sha1 === "string" ? sidecarManifest.sha1 : undefined),
          size: current.size ?? (typeof sidecarManifest?.size === "number" ? sidecarManifest.size : undefined),
          fileNames: names,
          cloudLinks: current.cloudLinks.length > 0 ? current.cloudLinks : sidecarLinks,
        };
        collected += 1;
        changed = true;
      }
    }
    if (changed) {
      await this.saveCatalog(catalog);
      for (const shard of shards) {
        if (!shard.isDirectory()) continue;
        const shardPath = path.join(this.root, "roms", shard.name);
        const entries = await fs.readdir(shardPath, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
          const directory = path.join(shardPath, entry.name);
          await fs.rm(path.join(directory, ROM_MANIFEST), { force: true });
          await fs.rm(path.join(directory, ROM_FILE_NAMES), { force: true });
          await fs.rm(path.join(directory, ROM_CLOUD_LINKS), { force: true });
        }
      }
    }
    return collected;
  }

  migrateLegacyRom(
    key: string,
    fileName: string,
    known: Partial<Checksums>,
  ): Promise<string | null> {
    return this.exclusive(() => this.migrateLegacyRomNow(key, fileName, known));
  }

  private async migrateLegacyRomNow(
    key: string,
    fileName: string,
    known: Partial<Checksums>,
  ): Promise<string | null> {
    if (!needsRomMigration(key, fileName)) {
      throw new ApiError(400, "STORAGE_KEY_INVALID", "存储键无效");
    }
    if (isMd5RomKey(key)) {
      const md5 = key.split("/")[2]!;
      const current = await this.findMd5Rom(md5);
      if (!current) return null;
      const next = current === key ? romStorageKey(md5, fileName) : current;
      const file = this.resolve(next);
      if (next !== current) await fs.rename(this.resolve(current), file);
      const directory = path.dirname(file);
      const manifest = await this.readManifest(md5, directory);
      const value =
        known.crc32 && known.sha1 && known.md5 === md5
          ? { size: (await fs.stat(file)).size, crc32: known.crc32, md5, sha1: known.sha1 }
          : completeChecksums(manifest, md5) ?? (await hashFile(file));
      const names =
        typeof manifest?.fileName === "string" ? [manifest.fileName, fileName] : [fileName];
      await this.syncRomMetadata(md5, names, value);
      await fs.rm(path.join(directory, ROM_MANIFEST), { force: true });
      await fs.rm(path.join(directory, ROM_FILE_NAMES), { force: true });
      await fs.rm(path.join(directory, ROM_CLOUD_LINKS), { force: true });
      return next;
    }
    const legacyKey = key.split("/").slice(0, 3).join("/");
    const legacyPath = this.resolve(legacyKey);
    const pendingKey = `${legacyKey}.migrating`;
    const sha1 = path.basename(legacyPath);
    const knownMd5 = known.md5 && /^[a-f0-9]{32}$/.test(known.md5) ? known.md5 : null;

    const sourceKey =
      (await this.findLegacyRom(sha1)) ?? ((await this.existsNow(pendingKey)) ? pendingKey : null);

    if (!sourceKey) {
      // 文件可能已在上次迁移中移走，只是数据库尚未更新。
      const moved = await this.findMigratedRom(sha1, knownMd5);
      if (moved) {
        const destination = this.resolve(moved);
        const value = await hashFile(destination);
        await this.syncRomMetadata(path.basename(path.dirname(destination)), [fileName], value);
        await this.removeLegacyDir(legacyPath);
      }
      return moved;
    }

    const source = this.resolve(sourceKey);
    const value =
      known.crc32 && knownMd5 && known.sha1 === sha1
        ? {
            size: (await fs.stat(source)).size,
            crc32: known.crc32,
            md5: knownMd5,
            sha1,
          }
        : await hashFile(source);
    const existing = await this.findMd5Rom(value.md5);
    const next = existing ?? romStorageKey(value.md5, fileName);
    const destination = this.resolve(next);
    const directory = path.dirname(destination);

    const legacyManifest = sourceKey === legacyKey ? null : await this.readSidecarManifest(legacyPath);
    const names =
      typeof legacyManifest?.fileName === "string"
        ? [legacyManifest.fileName, fileName]
        : [fileName];
    if (existing) {
      await this.ensureSameRom(destination, value);
      await this.syncRomMetadata(value.md5, names, value);
      await fs.rm(source, { force: true });
    } else {
      await fs.mkdir(directory, { recursive: true });
      await this.syncRomMetadata(value.md5, names, value);
      await fs.rename(source, destination);
    }
    await this.removeLegacyDir(legacyPath);
    return next;
  }

  private async removeLegacyDir(directory: string): Promise<void> {
    const stat = await fs.stat(directory).catch(() => null);
    if (stat?.isDirectory()) {
      if (await this.findRomFile(directory)) return;
      await fs.rm(path.join(directory, ROM_MANIFEST), { force: true });
      await removeEmptyDir(directory);
    }
    await removeEmptyDir(path.dirname(directory));
  }

  private async findMigratedRom(sha1: string, md5: string | null): Promise<string | null> {
    const matches = async (key: string): Promise<boolean> => {
      if (!(await this.existsNow(key))) return false;
      const file = this.resolve(key);
      const manifest = await this.readManifest(path.basename(path.dirname(file)), path.dirname(file));
      const actual = typeof manifest?.sha1 === "string" ? manifest.sha1 : (await hashFile(file)).sha1;
      return actual === sha1;
    };
    const known = md5 ? await this.findMd5Rom(md5) : null;
    if (known && (await matches(known))) return known;
    const root = path.join(this.root, "roms");
    const shards = await fs.readdir(root).catch(() => [] as string[]);
    for (const shard of shards) {
      const names = await fs.readdir(path.join(root, shard)).catch(() => [] as string[]);
      for (const name of names) {
        if (!isMd5RomKey(`roms/${shard}/${name}/${name}`)) continue;
        const key = await this.findMd5Rom(name);
        if (key && (await matches(key))) return key;
      }
    }
    return null;
  }

  write(
    input: StorageInput,
    namespace: StorageNamespace,
    fileName?: string,
  ): Promise<StoredObject> {
    return this.exclusive(async () => {
      const staged = await this.stageNow(input);
      try {
        return await this.commitNow(staged, namespace, fileName);
      } finally {
        await fs.rm(this.tempPath(staged), { force: true });
      }
    });
  }

  writeAt(key: string, input: StorageInput): Promise<Checksums> {
    return this.exclusive(async () => {
      const target = this.resolve(key);
      const staged = await this.stageNow(input);
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(this.tempPath(staged), target);
        return checksums(staged);
      } finally {
        await fs.rm(this.tempPath(staged), { force: true });
      }
    });
  }

  read(key: string, range?: ByteRange): Promise<Readable> {
    return this.exclusive(() => this.readNow(key, range));
  }

  private async readNow(key: string, range?: ByteRange): Promise<Readable> {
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

  delete(key: string): Promise<void> {
    return this.exclusive(async () => {
      const target = this.resolve(key);
      await fs.rm(target, { force: true });
      if (!isRomDirectory(key.split("/"))) return;
      const directory = path.dirname(target);
      if (await this.findRomFile(directory)) return;
      await fs.rm(path.join(directory, ROM_MANIFEST), { force: true });
      if (isMd5RomKey(key)) {
        await fs.rm(path.join(directory, ROM_FILE_NAMES), { force: true });
        await fs.rm(path.join(directory, ROM_CLOUD_LINKS), { force: true });
        const md5 = this.md5FromKey(key);
        if (md5) {
          const catalog = await this.loadCatalog();
          if (catalog[md5]) {
            delete catalog[md5];
            await this.saveCatalog(catalog);
          }
        }
      }
      await removeEmptyDir(directory);
      await removeEmptyDir(path.dirname(directory));
    });
  }

  exists(key: string): Promise<boolean> {
    return this.exclusive(() => this.existsNow(key));
  }

  listRomFiles(): Promise<string[]> {
    return this.exclusive(() => this.listRomFilesNow());
  }

  private async listRomFilesNow(): Promise<string[]> {
    const keys = new Set<string>();
    const root = path.join(this.root, "roms");
    let shards: Dirent[];
    try {
      shards = await fs.readdir(root, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardPath = path.join(root, shard.name);
      let entries: Dirent[];
      try {
        entries = await fs.readdir(shardPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isFile()) {
          const key = `roms/${shard.name}/${entry.name}`;
          if (isLegacyRomKey(key)) keys.add(key);
          continue;
        }
        if (!entry.isDirectory()) continue;
        const directoryKey = `roms/${shard.name}/${entry.name}`;
        let files: Dirent[];
        try {
          files = await fs.readdir(path.join(shardPath, entry.name), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const file of files) {
          if (!file.isFile()) continue;
          const key = `${directoryKey}/${file.name}`;
          if (
            isMd5RomKey(key) ||
            (isLegacyRomKey(directoryKey) &&
              isRomFileName(file.name) &&
              !(entry.name.length === 40 && file.name.toLowerCase() === ROM_FILE_NAMES))
          ) {
            keys.add(key);
          }
        }
      }
    }
    return [...keys].sort();
  }

  private async existsNow(key: string): Promise<boolean> {
    try {
      return (await fs.stat(this.resolve(key))).isFile();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }

  size(key: string): Promise<number> {
    return this.exclusive(() => this.sizeNow(key));
  }

  private async sizeNow(key: string): Promise<number> {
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

  check(): Promise<void> {
    return this.exclusive(() => this.checkNow());
  }

  private async checkNow(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    await fs.access(this.root, constants.R_OK | constants.W_OK);
    const probe = path.join(this.root, `.health-${randomUUID()}`);
    await fs.writeFile(probe, "", { flag: "wx" });
    await fs.rm(probe, { force: true });
  }
}

async function replaceFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "EPERM" && code !== "EEXIST" && code !== "EACCES") throw error;
    await fs.copyFile(from, to);
    await fs.rm(from, { force: true });
  }
}

async function moveEntry(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (errorCode(error) !== "EXDEV") throw error;
    await fs.cp(from, to, { recursive: true, force: false, errorOnExist: true });
    await fs.rm(from, { recursive: true, force: true });
  }
}

async function hashFile(file: string): Promise<Checksums> {
  const md5 = createHash("md5");
  const sha1 = createHash("sha1");
  let crc = 0xffffffff;
  let size = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    md5.update(chunk);
    sha1.update(chunk);
    size += chunk.length;
    for (let i = 0; i < chunk.length; i++) {
      crc = CRC_TABLE[(crc ^ chunk[i]!) & 0xff]! ^ (crc >>> 8);
    }
  }
  return {
    size,
    crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0"),
    md5: md5.digest("hex"),
    sha1: sha1.digest("hex"),
  };
}

function checksums(value: Checksums): Checksums {
  return {
    size: value.size,
    crc32: value.crc32,
    md5: value.md5,
    sha1: value.sha1,
  };
}

function completeChecksums(value: StoredManifest | null, md5: string): Checksums | null {
  if (
    value?.crc32 &&
    value.sha1 &&
    typeof value.size === "number" &&
    (!value.md5 || value.md5 === md5)
  ) {
    return { size: value.size, crc32: value.crc32, md5, sha1: value.sha1 };
  }
  return null;
}

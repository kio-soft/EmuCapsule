import type { StorageService } from "../storage/storage.service";
import type { OpenedRomFile } from "../storage/storage.service";

export interface RomFileRef {
  storageKey: string | null;
  md5: string | null;
  fileName: string;
}

/** 仓库副本仍在，或路径索引里至少有一条仍存在的扫描路径。 */
export async function romHasFile(
  storage: StorageService,
  rom: Pick<RomFileRef, "storageKey" | "md5">,
): Promise<boolean> {
  if (rom.storageKey && (await storage.exists(rom.storageKey))) return true;
  return Boolean(rom.md5 && (await storage.hasExistingRomPath(rom.md5)));
}

/** 有 MD5 时从 `roms.json` 读取文件名，不要求仓库副本。 */
export async function romFileNames(
  storage: StorageService,
  rom: RomFileRef,
): Promise<string[]> {
  const recorded = rom.md5
    ? await storage.readRomFileNamesByMd5(rom.md5)
    : rom.storageKey
      ? await storage.readRomFileNames(rom.storageKey)
      : [];
  return [...new Set([rom.fileName, ...recorded])];
}

/**
 * 有仓库 `storageKey` 且文件仍在时读仓库；
 * 否则打开 `rom-paths.json` 里第一条仍存在的路径，zip 则取出包内文件。
 */
export async function openRomFile(
  storage: StorageService,
  rom: Pick<RomFileRef, "storageKey" | "md5">,
): Promise<OpenedRomFile | null> {
  if (rom.storageKey && (await storage.exists(rom.storageKey))) {
    const size = await storage.size(rom.storageKey);
    const storageKey = rom.storageKey;
    return {
      size,
      read: (range) => storage.read(storageKey, range),
      dispose: async () => undefined,
    };
  }
  if (!rom.md5) return null;
  const record = await storage.firstExistingRomPath(rom.md5);
  if (!record) return null;
  return storage.openScannedRom(record);
}

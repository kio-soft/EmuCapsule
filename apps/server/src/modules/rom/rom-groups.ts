import { isMd5RomKey } from "../storage/storage.service";

interface GroupableRom {
  id: string;
  platformId: string;
  fileName: string;
  sha1: string | null;
  md5: string | null;
  storageKey: string | null;
}

export interface RomGroupRows<T> {
  key: string;
  roms: T[];
}

/** 同平台、SHA-1 相同的记录归为一组，没有 SHA-1 的记录各自一组。保持首次出现的顺序。 */
export function groupRoms<T extends GroupableRom>(rows: readonly T[]): RomGroupRows<T>[] {
  const groups = new Map<string, RomGroupRows<T>>();
  for (const row of rows) {
    const key = row.sha1 ? `${row.platformId}:${row.sha1.toLowerCase()}` : `id:${row.id}`;
    const group = groups.get(key);
    if (group) group.roms.push(row);
    else groups.set(key, { key, roms: [row] });
  }
  return [...groups.values()];
}

/** 组内任一记录的文件名，或 `roms.json` 里的别名匹配时，保留整组。 */
export function filterRomGroups<T extends GroupableRom>(
  groups: RomGroupRows<T>[],
  keyword: string,
  aliasMatches: ReadonlySet<string>,
): RomGroupRows<T>[] {
  const needle = keyword.toLowerCase();
  return groups.filter((group) =>
    group.roms.some((rom) => {
      if (rom.fileName.toLowerCase().includes(needle)) return true;
      const md5 =
        rom.md5 || (rom.storageKey && isMd5RomKey(rom.storageKey) ? rom.storageKey.split("/")[2] : null);
      return Boolean(md5 && aliasMatches.has(md5));
    }),
  );
}

/** 限制并发地处理列表，结果保持原顺序。 */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

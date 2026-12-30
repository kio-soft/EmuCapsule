import type { Paginated } from "@emucapsule/shared";
import type { CloudLink, RomSummary } from "./api/types";

export const UNATTACHED_PAGE_SIZES = [10, 20, 50, 100];
export const DEFAULT_UNATTACHED_PAGE_SIZE = 20;
/** `GET /api/cloud-links` 一次最多接受的归属 id 数。 */
const LINK_BATCH = 100;

export interface UnattachedGroupData {
  key: string;
  roms: RomSummary[];
}

export interface UnattachedGroup {
  key: string;
  rom: RomSummary;
  roms: RomSummary[];
  fileNames: string[];
  links: CloudLink[];
}

export interface UnattachedPage {
  groups: UnattachedGroup[];
  linksByRom: Map<string, CloudLink[]>;
  page: number;
  total: number;
}

type Params = Record<string, string | number>;

export interface UnattachedSource {
  groups(params: Params): Promise<Paginated<UnattachedGroupData>>;
  links(params: Params): Promise<CloudLink[]>;
}

function collectLinks(roms: RomSummary[], linksByRom: Map<string, CloudLink[]>): CloudLink[] {
  const links: CloudLink[] = [];
  const seen = new Set<string>();
  for (const rom of roms) {
    for (const link of linksByRom.get(rom.id) ?? []) {
      const key = `${link.provider}\n${link.url}`;
      if (seen.has(link.id) || seen.has(key)) continue;
      seen.add(link.id);
      seen.add(key);
      links.push(link);
    }
  }
  return links;
}

export function presentGroup(
  { key, roms }: UnattachedGroupData,
  linksByRom: Map<string, CloudLink[]>,
): UnattachedGroup {
  return {
    key,
    rom: roms[0]!,
    roms,
    fileNames: [...new Set(roms.flatMap((rom) => [rom.fileName, ...(rom.fileNames ?? [])]))],
    links: collectLinks(roms, linksByRom),
  };
}

/** 只读取当前页的 ROM 和它们的网盘链接。页码超出范围时改读最后一页。 */
export async function fetchUnattachedPage(
  source: UnattachedSource,
  query: { q: string; page: number; pageSize: number },
): Promise<UnattachedPage> {
  const fetchPage = (page: number) =>
    source.groups({ ...(query.q ? { q: query.q } : {}), page, pageSize: query.pageSize });

  let page = query.page;
  let result = await fetchPage(page);
  const last = Math.max(1, Math.ceil(result.meta.total / query.pageSize));
  if (page > last) {
    page = last;
    result = result.meta.total > 0 ? await fetchPage(page) : result;
  }

  const ids = result.data.flatMap((group) => group.roms.map((rom) => rom.id));
  const linksByRom = new Map<string, CloudLink[]>();
  for (let start = 0; start < ids.length; start += LINK_BATCH) {
    const links = await source.links({
      ownerType: "rom",
      ownerIds: ids.slice(start, start + LINK_BATCH).join(","),
    });
    for (const link of links) {
      if (!link.romId) continue;
      const owned = linksByRom.get(link.romId);
      if (owned) owned.push(link);
      else linksByRom.set(link.romId, [link]);
    }
  }

  return {
    groups: result.data.map((group) => presentGroup(group, linksByRom)),
    linksByRom,
    page,
    total: result.meta.total,
  };
}

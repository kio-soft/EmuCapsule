import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { isMd5RomKey, StorageService, type StoredCloudLink } from "../storage/storage.service";
import { normalizeUrl } from "./cloud-link.create";

@Injectable()
export class CloudLinkStorageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async syncRom(romId: string): Promise<void> {
    const rom = await this.prisma.rom.findUnique({
      where: { id: romId },
      select: { storageKey: true, md5: true },
    });
    if (!rom) return;
    if (rom.storageKey) {
      await this.syncStorageKey(rom.storageKey);
      return;
    }
    if (!rom.md5) return;
    const stored = await this.prisma.rom.findMany({
      where: { md5: rom.md5, storageKey: { not: null } },
      select: { storageKey: true },
      distinct: ["storageKey"],
    });
    for (const row of stored) {
      if (row.storageKey) await this.syncStorageKey(row.storageKey);
    }
  }

  async syncStorageKey(storageKey: string): Promise<void> {
    if (!isMd5RomKey(storageKey) || !(await this.storage.exists(storageKey))) return;
    const md5 = storageKey.split("/")[2]!;
    const roms = await this.prisma.rom.findMany({
      where: { OR: [{ storageKey }, { md5 }] },
      select: { id: true },
    });
    const links = roms.length
      ? await this.prisma.cloudLink.findMany({
          where: { romId: { in: roms.map((rom) => rom.id) } },
          orderBy: [{ isPrimary: "desc" }, { provider: "asc" }, { url: "asc" }, { id: "asc" }],
        })
      : [];
    await this.storage.writeRomCloudLinks(storageKey, mergeLinks(links));
  }

  async syncAll(): Promise<void> {
    const roms = await this.prisma.rom.findMany({
      where: { storageKey: { not: null } },
      select: { id: true, storageKey: true, md5: true },
    });
    const byKey = new Map<string, string[]>();
    for (const rom of roms) {
      if (!rom.storageKey || !isMd5RomKey(rom.storageKey)) continue;
      const ids = byKey.get(rom.storageKey) ?? [];
      ids.push(rom.id);
      byKey.set(rom.storageKey, ids);
    }
    const links = roms.length
      ? await this.prisma.cloudLink.findMany({
          where: { romId: { in: roms.map((rom) => rom.id) } },
          orderBy: [{ isPrimary: "desc" }, { provider: "asc" }, { url: "asc" }, { id: "asc" }],
        })
      : [];
    const linksByRom = new Map<string, typeof links>();
    for (const link of links) {
      if (!link.romId) continue;
      const list = linksByRom.get(link.romId) ?? [];
      list.push(link);
      linksByRom.set(link.romId, list);
    }
    const entries = [];
    for (const [storageKey, ids] of byKey) {
      if (!(await this.storage.exists(storageKey))) continue;
      entries.push({
        key: storageKey,
        links: mergeLinks(ids.flatMap((id) => linksByRom.get(id) ?? [])),
      });
    }
    await this.storage.writeRomCloudLinkCatalog(entries);
  }
}

function mergeLinks(
  links: Array<{
    provider: string;
    url: string;
    normalizedUrl: string;
    password: string | null;
    isPrimary: boolean;
    note: string | null;
  }>,
): StoredCloudLink[] {
  const merged = new Map<string, StoredCloudLink>();
  for (const link of links) {
    const key = `${link.provider}\n${link.normalizedUrl || normalizeUrl(link.url)}`;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, {
        provider: link.provider,
        url: link.url,
        password: link.password,
        isPrimary: link.isPrimary,
        note: link.note,
      });
      continue;
    }
    if (!current.password && link.password) current.password = link.password;
    if (!current.note && link.note) current.note = link.note;
    if (link.isPrimary) current.isPrimary = true;
  }
  return [...merged.values()].sort(
    (a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) ||
      a.provider.localeCompare(b.provider) ||
      a.url.localeCompare(b.url),
  );
}

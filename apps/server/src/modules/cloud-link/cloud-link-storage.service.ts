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
    if (rom.md5) {
      await this.syncMd5(rom.md5);
      return;
    }
    if (rom.storageKey) await this.syncStorageKey(rom.storageKey);
  }

  async syncStorageKey(storageKey: string): Promise<void> {
    if (!isMd5RomKey(storageKey)) return;
    await this.syncMd5(storageKey.split("/")[2]!);
  }

  async syncAll(): Promise<void> {
    const roms = await this.prisma.rom.findMany({
      where: { OR: [{ md5: { not: null } }, { storageKey: { not: null } }] },
      select: { md5: true, storageKey: true },
    });
    const md5s = new Set<string>();
    for (const rom of roms) {
      if (rom.md5) md5s.add(rom.md5);
      else if (rom.storageKey && isMd5RomKey(rom.storageKey)) {
        md5s.add(rom.storageKey.split("/")[2]!);
      }
    }
    for (const md5 of md5s) await this.syncMd5(md5);
  }

  private async syncMd5(md5: string): Promise<void> {
    const roms = await this.prisma.rom.findMany({
      where: {
        OR: [{ md5 }, { storageKey: { contains: `/${md5}/` } }],
      },
      select: { id: true, storageKey: true },
    });
    const links = roms.length
      ? await this.prisma.cloudLink.findMany({
          where: { romId: { in: roms.map((rom) => rom.id) } },
          orderBy: [{ isPrimary: "desc" }, { provider: "asc" }, { url: "asc" }, { id: "asc" }],
        })
      : [];
    const merged = mergeLinks(links);
    for (const rom of roms) {
      if (rom.storageKey && isMd5RomKey(rom.storageKey) && (await this.storage.exists(rom.storageKey))) {
        await this.storage.writeRomCloudLinks(rom.storageKey, merged);
        return;
      }
    }
    await this.storage.writeRomCloudLinksByMd5(md5, merged);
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

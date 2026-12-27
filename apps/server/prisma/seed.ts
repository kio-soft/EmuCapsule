import { PrismaClient } from "@prisma/client";
import { SCRAPE_SOURCES } from "@emucapsule/shared";

const prisma = new PrismaClient();

function normalizeUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
}

const SOURCE_LABELS: Record<(typeof SCRAPE_SOURCES)[number], string> = {
  screenscraper: "ScreenScraper",
  launchbox: "LaunchBox",
  regvault: "REG-Vault",
  hfsplay: "HFS-DB",
  igdb: "IGDB",
};

async function main(): Promise<void> {
  const platforms = [
    { id: "plat_fc", code: "fc", name: "FC", manufacturer: "Nintendo" },
    { id: "plat_snes", code: "snes", name: "SFC", manufacturer: "Nintendo" },
    { id: "plat_md", code: "md", name: "MD", manufacturer: "Sega" },
    { id: "plat_gb", code: "gb", name: "GB", manufacturer: "Nintendo" },
    { id: "plat_ps1", code: "ps1", name: "PlayStation", manufacturer: "Sony" },
  ];

  for (const platform of platforms) {
    await prisma.platform.upsert({
      where: { id: platform.id },
      update: {
        code: platform.code,
        name: platform.name,
        manufacturer: platform.manufacturer,
      },
      create: platform,
    });
  }

  for (const source of SCRAPE_SOURCES) {
    await prisma.scrapeSource.upsert({
      where: { id: source },
      update: { label: SOURCE_LABELS[source] },
      create: {
        id: source,
        label: SOURCE_LABELS[source],
        note: null,
      },
    });
  }

  await prisma.game.upsert({
    where: { id: "game_star_sea" },
    update: {
      platformId: "plat_snes",
      title: "星海传说",
      sortTitle: "xinghaichuanshuo",
      description: "种子数据：一部作品下的多地区、同转储跨区、多语言、全球版、汉化和改版。",
      developer: "星潮工作室",
      publisher: "星潮",
      releaseYear: 1995,
    },
    create: {
      id: "game_star_sea",
      platformId: "plat_snes",
      title: "星海传说",
      sortTitle: "xinghaichuanshuo",
      description: "种子数据：一部作品下的多地区、同转储跨区、多语言、全球版、汉化和改版。",
      developer: "星潮工作室",
      publisher: "星潮",
      releaseYear: 1995,
    },
  });

  const releases = [
    {
      id: "rel_jp",
      title: "星海传说",
      region: "jp",
      variantType: "original",
      language: "ja",
      baseReleaseId: null as string | null,
    },
    {
      id: "rel_us",
      title: "Star Sea Legend",
      region: "us",
      variantType: "original",
      language: "en",
      baseReleaseId: null,
    },
    {
      id: "rel_eu",
      title: "Star Sea Legend",
      region: "eu",
      variantType: "original",
      language: "en",
      baseReleaseId: null,
    },
    {
      id: "rel_world",
      title: "Star Sea Legend",
      region: "world",
      variantType: "original",
      language: "en,ja,fr",
      baseReleaseId: null,
    },
    {
      id: "rel_cn",
      title: "星海传说 汉化版",
      region: "cn",
      variantType: "translation",
      language: "zh",
      baseReleaseId: "rel_jp",
    },
    {
      id: "rel_hack",
      title: "星海传说 难度改版",
      region: "jp",
      variantType: "hack",
      language: "ja",
      baseReleaseId: "rel_jp",
    },
  ];

  for (const release of releases) {
    await prisma.release.upsert({
      where: { id: release.id },
      update: {
        gameId: "game_star_sea",
        title: release.title,
        region: release.region,
        variantType: release.variantType,
        language: release.language,
        baseReleaseId: release.baseReleaseId,
      },
      create: {
        id: release.id,
        gameId: "game_star_sea",
        title: release.title,
        region: release.region,
        variantType: release.variantType,
        language: release.language,
        baseReleaseId: release.baseReleaseId,
      },
    });
  }

  const roms = [
    {
      id: "rom_jp",
      fileName: "Star Sea Legend (Japan).sfc",
      size: 2097152n,
      crc32: "a1b2c3d4",
      md5: "11111111111111111111111111111111",
      sha1: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      notes: "日版转储。",
    },
    {
      id: "rom_us",
      fileName: "Star Sea Legend (USA).sfc",
      size: 2097152n,
      crc32: "b2c3d4e5",
      md5: "22222222222222222222222222222222",
      sha1: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      notes: "美版与欧版共用的同一份转储。",
    },
    {
      id: "rom_world",
      fileName: "Star Sea Legend (World).sfc",
      size: 4194304n,
      crc32: "c3d4e5f6",
      md5: "33333333333333333333333333333333",
      sha1: "cccccccccccccccccccccccccccccccccccccccc",
      notes: "多语言 ROM，同一文件包含英、日、法。",
    },
    {
      id: "rom_cn",
      fileName: "Star Sea Legend (China).sfc",
      size: 2097152n,
      crc32: "d4e5f6a7",
      md5: "44444444444444444444444444444444",
      sha1: "dddddddddddddddddddddddddddddddddddddddd",
      notes: "汉化补丁后的文件。",
    },
    {
      id: "rom_hack",
      fileName: "Star Sea Legend (Japan) [Hard].sfc",
      size: 2097152n,
      crc32: "e5f6a7b8",
      md5: "55555555555555555555555555555555",
      sha1: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      notes: "以日版为底本的改版。",
    },
  ];

  for (const rom of roms) {
    await prisma.rom.upsert({
      where: { id: rom.id },
      update: {
        platformId: "plat_snes",
        fileName: rom.fileName,
        size: rom.size,
        crc32: rom.crc32,
        md5: rom.md5,
        sha1: rom.sha1,
        notes: rom.notes,
      },
      create: {
        id: rom.id,
        platformId: "plat_snes",
        fileName: rom.fileName,
        size: rom.size,
        crc32: rom.crc32,
        md5: rom.md5,
        sha1: rom.sha1,
        notes: rom.notes,
      },
    });
  }

  const links = [
    { releaseId: "rel_jp", romId: "rom_jp" },
    { releaseId: "rel_us", romId: "rom_us" },
    { releaseId: "rel_eu", romId: "rom_us" },
    { releaseId: "rel_world", romId: "rom_world" },
    { releaseId: "rel_cn", romId: "rom_cn" },
    { releaseId: "rel_hack", romId: "rom_hack" },
  ];

  for (const link of links) {
    await prisma.releaseRom.upsert({
      where: {
        releaseId_romId: { releaseId: link.releaseId, romId: link.romId },
      },
      update: { discNumber: 1, sortOrder: 0 },
      create: {
        releaseId: link.releaseId,
        romId: link.romId,
        discNumber: 1,
        sortOrder: 0,
      },
    });
  }

  await prisma.mediaAsset.upsert({
    where: { id: "media_game_cover" },
    update: {
      gameId: "game_star_sea",
      releaseId: null,
      romId: null,
      mediaType: "cover",
      region: null,
      source: "upload",
    },
    create: {
      id: "media_game_cover",
      gameId: "game_star_sea",
      mediaType: "cover",
      source: "upload",
    },
  });

  const cloudLinks = [
    {
      id: "cl_baidu_us",
      provider: "baidu",
      url: "https://pan.baidu.com/s/1StarSeaUS",
      password: "ab12",
      isPrimary: true,
      note: "美版整包",
      releaseId: "rel_us",
      romId: null as string | null,
    },
    {
      id: "cl_115_jp",
      provider: "115",
      url: "https://115.com/s/star-sea-jp",
      password: null,
      isPrimary: true,
      note: "日版单文件",
      releaseId: null,
      romId: "rom_jp",
    },
    {
      id: "cl_115_world",
      provider: "115",
      url: "https://115.com/s/star-sea-world",
      password: "w0rld",
      isPrimary: true,
      note: "全球版整包",
      releaseId: "rel_world",
      romId: null,
    },
    {
      id: "cl_baidu_hack",
      provider: "baidu",
      url: "https://pan.baidu.com/s/1StarSeaHack",
      password: "hack",
      isPrimary: true,
      note: "改版单文件",
      releaseId: null,
      romId: "rom_hack",
    },
  ];

  for (const link of cloudLinks) {
    const normalizedUrl = normalizeUrl(link.url);
    await prisma.cloudLink.upsert({
      where: { id: link.id },
      update: {
        provider: link.provider,
        url: link.url,
        normalizedUrl,
        password: link.password,
        isPrimary: link.isPrimary,
        note: link.note,
        releaseId: link.releaseId,
        romId: link.romId,
      },
      create: {
        id: link.id,
        provider: link.provider,
        url: link.url,
        normalizedUrl,
        password: link.password,
        isPrimary: link.isPrimary,
        note: link.note,
        releaseId: link.releaseId,
        romId: link.romId,
      },
    });
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error: unknown) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });

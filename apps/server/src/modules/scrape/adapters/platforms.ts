interface PlatformMapping {
  screenscraper: string;
  launchbox: string;
  regvault: string;
  hfsplay: string;
  igdb: number;
}

// 各来源自己的平台编号。未列出的自定义平台使用原平台代码。
export const PLATFORMS: Record<string, PlatformMapping> = {
  fc: { screenscraper: "3", launchbox: "Nintendo Entertainment System", regvault: "nes", hfsplay: "36012", igdb: 18 },
  nes: { screenscraper: "3", launchbox: "Nintendo Entertainment System", regvault: "nes", hfsplay: "36012", igdb: 18 },
  snes: { screenscraper: "4", launchbox: "Super Nintendo Entertainment System", regvault: "snes", hfsplay: "82351", igdb: 19 },
  md: { screenscraper: "1", launchbox: "Sega Genesis", regvault: "megadrive", hfsplay: "33149", igdb: 29 },
  gb: { screenscraper: "9", launchbox: "Nintendo Game Boy", regvault: "gb", hfsplay: "36022", igdb: 33 },
  gbc: { screenscraper: "10", launchbox: "Nintendo Game Boy Color", regvault: "gbc", hfsplay: "89235", igdb: 22 },
  gba: { screenscraper: "12", launchbox: "Nintendo Game Boy Advance", regvault: "gba", hfsplay: "89234", igdb: 24 },
  ps1: { screenscraper: "57", launchbox: "Sony Playstation", regvault: "psx", hfsplay: "82937", igdb: 7 },
  n64: { screenscraper: "14", launchbox: "Nintendo 64", regvault: "n64", hfsplay: "32765", igdb: 4 },
  nds: { screenscraper: "15", launchbox: "Nintendo DS", regvault: "nds", hfsplay: "98132", igdb: 20 },
  ps2: { screenscraper: "58", launchbox: "Sony Playstation 2", regvault: "ps2", hfsplay: "83494", igdb: 8 },
  dreamcast: { screenscraper: "23", launchbox: "Sega Dreamcast", regvault: "dreamcast", hfsplay: "83702", igdb: 23 },
  saturn: { screenscraper: "22", launchbox: "Sega Saturn", regvault: "saturn", hfsplay: "82924", igdb: 32 },
};

type SourceKey = keyof PlatformMapping;

export function toExternal(source: SourceKey, code: string | undefined): string | undefined {
  if (!code) return undefined;
  const mapping = PLATFORMS[code];
  return mapping ? String(mapping[source]) : code;
}

export function fromExternal(
  source: SourceKey,
  value: string | null | undefined,
  preferred?: string,
): string | null {
  if (value === null || value === undefined || value === "") return null;
  const matches = Object.entries(PLATFORMS).filter(
    ([, mapping]) => String(mapping[source]).toLowerCase() === value.toLowerCase(),
  );
  if (preferred && matches.some(([code]) => code === preferred)) return preferred;
  return matches[0]?.[0] ?? value;
}

export function samePlatform(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return true;
  if (a === b) return true;
  const aliases: Record<string, string> = { nes: "fc" };
  return (aliases[a] ?? a) === (aliases[b] ?? b);
}

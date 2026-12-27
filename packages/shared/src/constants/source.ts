export const SCRAPE_SOURCES = [
  "screenscraper",
  "launchbox",
  "regvault",
  "hfsplay",
  "igdb",
] as const;

export type ScrapeSourceId = (typeof SCRAPE_SOURCES)[number];

/** Manual uploads use this source value and are not a scrape adapter. */
export const UPLOAD_SOURCE = "upload";

export function isScrapeSourceId(value: string): value is ScrapeSourceId {
  return (SCRAPE_SOURCES as readonly string[]).includes(value);
}

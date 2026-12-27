import type { MediaType } from "../constants/media-type";
import type { Region } from "../constants/region";
import type { ScrapeSourceId } from "../constants/source";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ScrapeChecksums {
  crc32?: string | null;
  md5?: string | null;
  sha1?: string | null;
  fileName?: string;
  size?: number;
}

export interface ScrapeSearchInput {
  query: string;
  platformCode?: string;
  checksums?: ScrapeChecksums;
  /** 只按校验和查询，未命中时不退回名称搜索。 */
  checksumOnly?: boolean;
}

export interface ScrapeCandidate {
  source: ScrapeSourceId;
  sourceId: string;
  title: string;
  platformCode: string | null;
  year: number | null;
  region: Region | null;
  matchedBy?: "checksum" | "title";
  aliases?: string[];
}

export interface ScrapeVariant {
  sourceId: string;
  title: string;
  region: Region | null;
  language: string | null;
  revision: string | null;
}

export interface ScrapeDetail {
  source: ScrapeSourceId;
  sourceId: string;
  titles: Record<string, string>;
  descriptions: Record<string, string>;
  developer: string | null;
  publisher: string | null;
  releaseYear: number | null;
  genres: string[];
  regions: Region[];
  variants: ScrapeVariant[];
  rawPayload: JsonValue;
}

export interface ScrapeMedia {
  mediaType: MediaType;
  region: Region | null;
  url: string;
  originalType: string;
  /** 来源明确绑定到某份转储时填写对应校验和。 */
  romChecksum?: string | null;
}

export interface ScrapeMediaList {
  media: ScrapeMedia[];
  unknownTypes: string[];
}

export interface ScrapeAdapter {
  readonly source: ScrapeSourceId;
  isConfigured(): boolean | Promise<boolean>;
  fetchSearch(input: ScrapeSearchInput): Promise<ScrapeCandidate[]>;
  fetchGameDetail(sourceId: string, platformCode?: string): Promise<ScrapeDetail>;
  listMedia(sourceId: string, platformCode?: string): Promise<ScrapeMediaList>;
}

export const MEDIA_STATUSES = [
  "pending",
  "stored",
  "missing",
  "failed",
] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

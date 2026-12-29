import type { ScrapeCandidate } from "@emucapsule/shared";

export interface GameSummary {
  id: string;
  title: string;
  platformId: string;
  releaseYear: number | null;
  coverMediaId: string | null;
  releaseCount: number;
}

export interface GameDetail {
  id: string;
  platformId: string;
  title: string;
  sortTitle: string;
  description: string | null;
  developer: string | null;
  publisher: string | null;
  releaseYear: number | null;
  userEditedFields: string[];
  coverMediaId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Release {
  id: string;
  gameId: string;
  title: string;
  region: string;
  variantType: string;
  baseReleaseId: string | null;
  language: string | null;
  revision: string | null;
  romCount: number;
}

export interface RomSummary {
  id: string;
  platformId?: string;
  fileName: string;
  fileNames?: string[];
  size: number;
  sha1: string | null;
  md5?: string | null;
  crc32?: string | null;
  discNumber?: number | null;
  sortOrder?: number;
  hasFile?: boolean;
  storageKey?: string | null;
  deduplicated?: boolean;
}

export interface MissingRomRelease {
  id: string;
  gameId: string;
  gameTitle: string;
  title: string;
  region: string;
  variantType: string;
}

export interface MissingRom {
  id: string;
  platformId: string;
  platformName: string;
  fileName: string;
  fileNames: string[];
  size: number;
  md5: string | null;
  sha1: string | null;
  crc32: string | null;
  storageKey: string;
  releases: MissingRomRelease[];
}

export interface RomScanResult {
  scanned: number;
  missing: MissingRom[];
}

export interface RomScanIssue {
  path: string;
  reason: string;
}

export interface RomScanImportResult {
  scanned: number;
  created: number;
  fileNamesAdded: number;
  skipped: RomScanIssue[];
  failed: RomScanIssue[];
}

export interface ServerSettings {
  libraryDir: string;
  defaultLibraryDir?: string;
  romScanDirs: string[];
}

export interface ReleaseDetail extends Release {
  roms: RomSummary[];
  cloudLinkCount: number;
}

export interface Media {
  id: string;
  gameId: string | null;
  releaseId: string | null;
  romId: string | null;
  mediaType: string;
  region: string | null;
  source: string;
  storageKey: string | null;
  sourceUrl: string | null;
  width: number | null;
  height: number | null;
  status: "pending" | "stored" | "missing" | "failed";
  error: string | null;
  createdAt: string;
}

export interface CloudLink {
  id: string;
  provider: string;
  url: string;
  password: string | null;
  isPrimary: boolean;
  note: string | null;
  releaseId: string | null;
  romId: string | null;
}

export interface ScrapeSource {
  id: string;
  label: string;
  configured: boolean;
  note: string | null;
}

export interface ScrapeJob {
  id: string;
  status: string;
  source: string;
  scope: string;
  mode: string;
  createdAt: string;
}

export interface ScrapeJobDetail extends ScrapeJob {
  ids: string[];
  progress: { done: number; total: number };
  errors: string[];
  attempts: number;
  scheduleId: string | null;
  resumeAt: string | null;
  finishedAt: string | null;
  media: Record<string, number>;
}

export interface ScrapeItem {
  id: string;
  jobId: string;
  scope: string;
  targetId: string;
  gameId: string | null;
  status: string;
  sourceId: string | null;
  candidates: ScrapeCandidate[] | null;
  result: Record<string, unknown> | null;
}

export interface ScrapeLog {
  id: string;
  jobId: string;
  level: string;
  message: string;
  createdAt: string;
}

export interface ScrapeSchedule {
  id: string;
  source: string;
  scope: string;
  ids: string[];
  cron: string;
  timezone: string;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

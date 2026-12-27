import type {
  MediaType,
  Region,
  ScrapeCandidate,
  ScrapeDetail,
  ScrapeMedia,
} from "@emucapsule/shared";
import { normalizeTitle } from "./adapters/common";
import { samePlatform } from "./adapters/platforms";

export interface MappingRelease {
  id: string;
  title: string;
  region: string;
  variantType: string;
  language: string | null;
  revision: string | null;
  userEditedFields: string[];
  romIds: string[];
}

export interface MappingRom {
  id: string;
  crc32: string | null;
  md5: string | null;
  sha1: string | null;
}

export interface MappingContext {
  gameId: string;
  scope: string;
  releaseId?: string;
  romId?: string;
  releases: MappingRelease[];
  roms: MappingRom[];
}

export interface MediaOwner {
  gameId: string | null;
  releaseId: string | null;
  romId: string | null;
}

export interface AssignedMedia {
  owner: MediaOwner;
  mediaType: MediaType;
  region: Region | null;
  url: string;
  originalType: string;
}

export type MatchDecision =
  | { kind: "matched"; candidate: ScrapeCandidate }
  | { kind: "ambiguous"; candidates: ScrapeCandidate[] }
  | { kind: "none" };

export function chooseCandidate(
  candidates: ScrapeCandidate[],
  titles: string[],
  platformCode: string,
): MatchDecision {
  const unique = new Map<string, ScrapeCandidate>();
  for (const candidate of candidates) {
    if (
      samePlatform(candidate.platformCode, platformCode) &&
      !unique.has(candidate.sourceId)
    ) {
      unique.set(candidate.sourceId, candidate);
    }
  }
  const list = [...unique.values()];
  if (list.length === 0) return { kind: "none" };

  const checksum = list.filter((c) => c.matchedBy === "checksum");
  if (checksum.length === 1) return { kind: "matched", candidate: checksum[0]! };
  if (checksum.length > 1) return { kind: "ambiguous", candidates: checksum };

  const wanted = new Set(titles.map(normalizeTitle).filter(Boolean));
  const exact = list.filter((candidate) =>
    [candidate.title, ...(candidate.aliases ?? [])].some((title) =>
      wanted.has(normalizeTitle(title)),
    ),
  );
  if (exact.length === 1) return { kind: "matched", candidate: exact[0]! };
  if (exact.length > 1) return { kind: "ambiguous", candidates: exact };
  // 只有模糊结果时交给操作者确认。
  return { kind: "ambiguous", candidates: list };
}

export function preferredText(values: Record<string, string>): string | null {
  const keys = ["zh", "zh-cn", "zh-CN", "zh-hans", "zh-Hans", "cn", "zhs", "zh-tw", "en", "default"];
  for (const key of keys) {
    const value = values[key]?.trim();
    if (value) return value;
  }
  for (const value of Object.values(values)) {
    if (value?.trim()) return value.trim();
  }
  return null;
}

function empty(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

export function fillGame(
  game: {
    title: string;
    description: string | null;
    developer: string | null;
    publisher: string | null;
    releaseYear: number | null;
    userEditedFields: string[];
  },
  detail: ScrapeDetail,
): Record<string, string | number> {
  const incoming: Record<string, string | number | null> = {
    title: preferredText(detail.titles),
    description: preferredText(detail.descriptions),
    developer: detail.developer,
    publisher: detail.publisher,
    releaseYear: detail.releaseYear,
  };
  const result: Record<string, string | number> = {};
  for (const [field, value] of Object.entries(incoming)) {
    if (game.userEditedFields.includes(field)) continue;
    if (!empty(game[field as keyof typeof game])) continue;
    if (!empty(value) && value !== null) result[field] = value;
  }
  return result;
}

export function fillRelease(
  release: MappingRelease,
  detail: ScrapeDetail,
): Record<string, string> {
  const variants = detail.variants.filter((v) => v.region === release.region);
  const result: Record<string, string> = {};
  const own = variants.find((v) => v.sourceId === detail.sourceId);
  const variant = own ?? (variants.length === 1 ? variants[0] : undefined);

  const set = (field: "title" | "language" | "revision", value: string | null | undefined): void => {
    if (release.userEditedFields.includes(field)) return;
    if (!empty(release[field]) || !value?.trim()) return;
    result[field] = value.trim();
  };
  if (variant) {
    set("title", variant.title);
    set("language", variant.language);
    set("revision", variant.revision);
  }
  return result;
}

export function ownerKey(owner: MediaOwner): string {
  if (owner.gameId) return `game:${owner.gameId}`;
  if (owner.releaseId) return `release:${owner.releaseId}`;
  return `rom:${owner.romId ?? ""}`;
}

export function mediaKey(
  owner: MediaOwner,
  mediaType: string,
  region: string | null,
  source: string,
): string {
  return JSON.stringify([ownerKey(owner), mediaType, region ?? null, source]);
}

export function primaryOwner(context: MappingContext): MediaOwner {
  if (context.scope === "release" && context.releaseId) {
    return { gameId: null, releaseId: context.releaseId, romId: null };
  }
  if (context.scope === "rom" && context.romId) {
    return { gameId: null, releaseId: null, romId: context.romId };
  }
  return { gameId: context.gameId, releaseId: null, romId: null };
}

function chooseRelease(
  context: MappingContext,
  region: string,
): MappingRelease | undefined {
  const matches = context.releases.filter((release) => release.region === region);
  if (context.releaseId) {
    const scoped = matches.find((r) => r.id === context.releaseId);
    if (scoped) return scoped;
  }
  if (context.romId) {
    const linked = matches.find((r) => r.romIds.includes(context.romId!));
    if (linked) return linked;
  }
  return matches.find((r) => r.variantType === "original") ?? matches[0];
}

function inScope(context: MappingContext, owner: MediaOwner): boolean {
  if (owner.gameId) return true;
  if (context.scope === "release" && context.releaseId) {
    if (owner.releaseId) return owner.releaseId === context.releaseId;
    if (owner.romId) {
      return (
        context.releases
          .find((r) => r.id === context.releaseId)
          ?.romIds.includes(owner.romId) ?? false
      );
    }
  }
  if (context.scope === "rom" && context.romId) {
    if (owner.romId) return owner.romId === context.romId;
    if (owner.releaseId) {
      return (
        context.releases
          .find((r) => r.id === owner.releaseId)
          ?.romIds.includes(context.romId!) ?? false
      );
    }
  }
  return true;
}

export function assignMedia(
  media: ScrapeMedia[],
  context: MappingContext,
  source: string,
): { assigned: AssignedMedia[]; missingReleases: string[] } {
  const assigned: AssignedMedia[] = [];
  const seen = new Set<string>();
  const missingReleases = new Set<string>();

  for (const item of media) {
    let owner: MediaOwner;
    if (item.romChecksum) {
      const checksum = item.romChecksum.toLowerCase();
      const rom = context.roms.find((r) =>
        [r.sha1, r.md5, r.crc32].some((value) => value?.toLowerCase() === checksum),
      );
      if (!rom) continue;
      owner = { gameId: null, releaseId: null, romId: rom.id };
    } else if (item.region) {
      const release = chooseRelease(context, item.region);
      if (!release) {
        missingReleases.add(item.region);
        continue;
      }
      owner = { gameId: null, releaseId: release.id, romId: null };
    } else {
      owner = { gameId: context.gameId, releaseId: null, romId: null };
    }
    if (!inScope(context, owner)) continue;
    const key = mediaKey(owner, item.mediaType, item.region, source);
    if (seen.has(key)) continue;
    seen.add(key);
    assigned.push({
      owner,
      mediaType: item.mediaType,
      region: item.region,
      url: item.url,
      originalType: item.originalType,
    });
  }
  return { assigned, missingReleases: [...missingReleases] };
}

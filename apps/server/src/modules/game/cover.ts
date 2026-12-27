import type { Region } from "@emucapsule/shared";

export interface CoverCandidate {
  id: string;
  region: string | null;
  source: string;
  createdAt: Date;
}

function compare(a: CoverCandidate, b: CoverCandidate): number {
  if (a.source !== b.source) {
    if (a.source === "upload") return -1;
    if (b.source === "upload") return 1;
    return a.source < b.source ? -1 : 1;
  }
  const time = a.createdAt.getTime() - b.createdAt.getTime();
  if (time !== 0) return time;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function selectCover(
  covers: CoverCandidate[],
  preferred: Region = "cn",
): string | null {
  const sorted = [...covers].sort(compare);
  const regions: Array<string | null> = [preferred, "world", null];
  for (const region of regions) {
    const found = sorted.find((cover) => cover.region === region);
    if (found) return found.id;
  }
  return sorted[0]?.id ?? null;
}

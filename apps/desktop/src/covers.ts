import type { Media } from "./api/types";

export function available(media: Media): boolean {
  return media.status === "stored" && Boolean(media.storageKey);
}

function sorted(media: Media[], type: string): Media[] {
  return media
    .filter((m) => m.mediaType === type && available(m))
    .sort((a, b) => {
      if (a.source !== b.source) {
        if (a.source === "upload") return -1;
        if (b.source === "upload") return 1;
        return a.source < b.source ? -1 : 1;
      }
      const time = Date.parse(a.createdAt) - Date.parse(b.createdAt);
      if (time !== 0) return time;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

export function gameCover(media: Media[], preferred: string): Media | undefined {
  const list = sorted(media.filter((m) => m.gameId), "cover");
  for (const region of [preferred, "world", null]) {
    const found = list.find((m) => m.region === region);
    if (found) return found;
  }
  return list[0];
}

export function releaseMedia(
  media: Media[],
  release: { id: string; region: string },
  type: "cover" | "screenshot",
): Media | undefined {
  const list = sorted(media, type);
  const own = list.filter((m) => m.releaseId === release.id);
  const game = list.filter((m) => m.gameId);
  return (
    own.find((m) => m.region === release.region) ??
    own.find((m) => m.region === null) ??
    game.find((m) => m.region === release.region) ??
    game.find((m) => m.region === null) ??
    game[0]
  );
}

export function mediaKind(media: Media): "image" | "video" | "file" {
  if (media.mediaType === "video") return "video";
  if (media.mediaType === "manual") return "file";
  return "image";
}

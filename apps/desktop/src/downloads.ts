import type { DownloadRequest } from "./download/types";
import { useDownloadsStore } from "./stores/downloads";

export async function downloadRom(request: DownloadRequest): Promise<boolean> {
  const queue = await useDownloadsStore().ready();
  const result = await queue.enqueue(request);
  return !result.duplicate;
}

export async function downloadReleaseLink(request: {
  releaseId: string;
  releaseTitle: string;
  gameId: string;
  gameTitle: string;
}): Promise<boolean> {
  const queue = await useDownloadsStore().ready();
  const result = await queue.enqueueLink(request);
  return !result.duplicate;
}

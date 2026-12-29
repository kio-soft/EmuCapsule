import type { DownloadStatus } from "./types";

export const downloadStatusLabels: Record<DownloadStatus, string> = {
  queued: "等待",
  downloading: "传输中",
  verifying: "校验中",
  paused: "已暂停",
  retrying: "等待重试",
  completed: "完成",
  failed: "失败",
  "verification-failed": "校验失败",
  "link-only": "仅链接",
};

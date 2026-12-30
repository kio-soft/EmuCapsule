import type { RomScanJob, RomScanJobStatus } from "@emucapsule/shared";

const DISMISSED_KEY = "emucapsule.dismissedScanJob";

export const scanStatusLabels: Record<RomScanJobStatus, string> = {
  running: "扫描中",
  cancelling: "正在取消",
  completed: "已完成",
  cancelled: "已取消",
  failed: "失败",
};

export function isScanActive(job: RomScanJob | null | undefined): boolean {
  return job?.status === "running" || job?.status === "cancelling";
}

export function scanPhaseLabel(job: RomScanJob): string {
  if (job.status === "cancelling") return "正在取消扫描…";
  if (job.phase === "discovering") return "正在查找文件…";
  if (job.phase === "finalizing") return "正在整理文件路径…";
  return "正在导入 ROM…";
}

/** 整体进度百分比；总数未知时返回 null。 */
export function scanPercent(job: RomScanJob): number | null {
  if (job.status === "completed") return 100;
  if (job.phase === "discovering") return null;
  const { done, total, currentBytes, currentTotalBytes } = job.progress;
  if (total === 0) return 100;
  const partial = currentTotalBytes > 0 ? Math.min(1, currentBytes / currentTotalBytes) : 0;
  return Math.min(100, Math.floor(((done + partial) / total) * 100));
}

export function scanCountsLabel(job: RomScanJob): string {
  const { created, fileNamesAdded, filtered, skipped, failed } = job.counts;
  const parts = [`新建 ${created}`];
  if (fileNamesAdded) parts.push(`补记文件名 ${fileNamesAdded}`);
  if (filtered) parts.push(`忽略 ${filtered}`);
  if (skipped) parts.push(`跳过 ${skipped}`);
  if (failed) parts.push(`失败 ${failed}`);
  return parts.join(" · ");
}

export function scanFinishedMessage(job: RomScanJob): string {
  if (job.status === "failed") return `ROM 扫描失败：${job.error ?? "未知错误"}`;
  const prefix = job.status === "cancelled" ? "ROM 扫描已取消" : "ROM 扫描完成";
  return `${prefix}，新建 ${job.counts.created} 条记录`;
}

export function loadDismissedScanJob(): string {
  try {
    return localStorage.getItem(DISMISSED_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveDismissedScanJob(id: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, id);
  } catch {
    // 记不住时下次打开会再显示一次结果。
  }
}

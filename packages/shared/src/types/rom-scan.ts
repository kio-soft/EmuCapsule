export interface RomScanIssue {
  path: string;
  reason: string;
}

export interface RomScanImportResult {
  scanned: number;
  created: number;
  fileNamesAdded: number;
  filtered: number;
  skipped: RomScanIssue[];
  failed: RomScanIssue[];
}

export type RomScanJobStatus = "running" | "cancelling" | "completed" | "cancelled" | "failed";

export type RomScanPhase = "discovering" | "importing" | "finalizing";

export interface RomScanProgress {
  /** 已处理完的候选文件数。 */
  done: number;
  /** 候选文件总数。遍历目录期间是目前已找到的数量。 */
  total: number;
  /** 正在遍历的目录或正在处理的文件。 */
  currentPath: string | null;
  /** 当前文件已读取的字节数；无法计量时为 0。 */
  currentBytes: number;
  /** 当前文件的总字节数；无法计量时为 0。 */
  currentTotalBytes: number;
}

export interface RomScanCounts {
  scanned: number;
  created: number;
  fileNamesAdded: number;
  filtered: number;
  skipped: number;
  failed: number;
}

export interface RomScanJob {
  id: string;
  status: RomScanJobStatus;
  phase: RomScanPhase;
  platformId: string;
  platformName: string;
  extensions: string[];
  progress: RomScanProgress;
  counts: RomScanCounts;
  /** 任务结束后给出；执行中为 null。 */
  result: RomScanImportResult | null;
  /** 本次新建的 Rom。任务结束前为空。 */
  createdRomIds: string[];
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

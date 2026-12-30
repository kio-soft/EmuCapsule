import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RomScanJob } from "@emucapsule/shared";
import {
  isScanActive,
  loadDismissedScanJob,
  saveDismissedScanJob,
  scanCountsLabel,
  scanFinishedMessage,
  scanPercent,
  scanPhaseLabel,
} from "./scan-job";

function job(changes: Partial<RomScanJob> = {}): RomScanJob {
  return {
    id: "j1",
    status: "running",
    phase: "importing",
    platformId: "p1",
    platformName: "FC",
    extensions: [".nes"],
    progress: { done: 1, total: 4, currentPath: "D:\\roms\\a.nes", currentBytes: 50, currentTotalBytes: 100 },
    counts: { scanned: 1, created: 1, fileNamesAdded: 0, filtered: 3, skipped: 0, failed: 1 },
    result: null,
    createdRomIds: [],
    error: null,
    startedAt: "2026-12-31T00:00:00.000Z",
    finishedAt: null,
    ...changes,
  };
}

describe("scan job", () => {
  it("treats running and cancelling jobs as active", () => {
    assert.equal(isScanActive(job()), true);
    assert.equal(isScanActive(job({ status: "cancelling" })), true);
    assert.equal(isScanActive(job({ status: "cancelled" })), false);
    assert.equal(isScanActive(null), false);
  });

  it("computes progress including the current file", () => {
    assert.equal(scanPercent(job()), 37);
    assert.equal(scanPercent(job({ phase: "discovering" })), null);
    assert.equal(scanPercent(job({ status: "completed" })), 100);
    const empty = { done: 0, total: 0, currentPath: null, currentBytes: 0, currentTotalBytes: 0 };
    assert.equal(scanPercent(job({ phase: "finalizing", progress: empty })), 100);
  });

  it("describes phase, counts and outcome", () => {
    assert.equal(scanPhaseLabel(job({ phase: "discovering" })), "正在查找文件…");
    assert.equal(scanPhaseLabel(job({ status: "cancelling" })), "正在取消扫描…");
    assert.equal(scanCountsLabel(job()), "新建 1 · 忽略 3 · 失败 1");
    assert.equal(scanFinishedMessage(job({ status: "completed" })), "ROM 扫描完成，新建 1 条记录");
    assert.equal(scanFinishedMessage(job({ status: "failed", error: "出错" })), "ROM 扫描失败：出错");
  });

  it("remembers the dismissed job", () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    });
    assert.equal(loadDismissedScanJob(), "");
    saveDismissedScanJob("j1");
    assert.equal(loadDismissedScanJob(), "j1");
  });
});

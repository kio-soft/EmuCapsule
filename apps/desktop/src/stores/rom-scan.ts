import { defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";
import type { Paginated, RomScanJob } from "@emucapsule/shared";
import { ApiError, enc, errorMessage, get, post, session } from "../api/client";
import { notify } from "../labels";
import {
  isScanActive,
  loadDismissedScanJob,
  saveDismissedScanJob,
  scanFinishedMessage,
} from "../scan-job";

const POLL_MS = 800;
const RETRY_MS = 3000;
const JOBS_PATH = "/roms/import-scan/jobs";

export const useRomScanStore = defineStore("romScan", () => {
  const job = shallowRef<RomScanJob | null>(null);
  const dismissedId = ref(loadDismissedScanJob());
  const connectionError = ref("");
  /** 扫描对话框打开时由对话框展示结果，不再弹出提示。 */
  const dialogOpen = ref(false);

  const active = computed(() => isScanActive(job.value));
  const visible = computed(() =>
    job.value && (active.value || job.value.id !== dismissedId.value) ? job.value : null,
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let started = false;

  function stop(): void {
    generation++;
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function schedule(action: () => Promise<void>, delay: number): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void action(), delay);
  }

  function apply(next: RomScanJob): void {
    const previous = job.value;
    // 取消请求与轮询可能交错返回，已结束的任务不再退回执行中。
    if (previous?.id === next.id && !isScanActive(previous)) return;
    if (previous?.id === next.id && previous.status === "cancelling" && next.status === "running") {
      return;
    }
    job.value = next;
    connectionError.value = "";
    if (isScanActive(next)) {
      schedule(poll, POLL_MS);
      return;
    }
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (previous?.id === next.id && !dialogOpen.value) {
      notify(scanFinishedMessage(next), next.status === "failed" ? "error" : "success");
    }
  }

  async function poll(): Promise<void> {
    const current = job.value;
    if (!current || !isScanActive(current)) return;
    const mine = generation;
    try {
      const next = await get<RomScanJob>(`${JOBS_PATH}/${enc(current.id)}`);
      if (mine === generation) apply(next);
    } catch (caught) {
      if (mine !== generation || !isScanActive(job.value)) return;
      if (caught instanceof ApiError && caught.status === 404) {
        job.value = null;
        connectionError.value = "";
        notify("扫描任务已中断，可能是服务端重启了，请重新扫描", "error");
        return;
      }
      connectionError.value = errorMessage(caught);
      schedule(poll, RETRY_MS);
    }
  }

  /** 取回服务端最近的扫描任务。 */
  async function sync(): Promise<void> {
    if (!session.token) return;
    const mine = generation;
    try {
      const list = await get<Paginated<RomScanJob>>(JOBS_PATH, { pageSize: 1 });
      if (mine !== generation) return;
      const latest = list.data[0];
      if (latest) apply(latest);
    } catch (caught) {
      if (mine !== generation) return;
      const retryable = caught instanceof ApiError && (caught.status === 0 || caught.status >= 500);
      if (retryable && !job.value) schedule(sync, RETRY_MS);
    }
  }

  function start(): void {
    if (started) return;
    started = true;
    watch(
      () => session.token,
      (token) => {
        stop();
        job.value = null;
        connectionError.value = "";
        if (token) void sync();
      },
      { immediate: true },
    );
  }

  /** 创建扫描任务。已有任务在执行时接上那个任务并返回 false。 */
  async function begin(platformId: string, extensions: string[]): Promise<boolean> {
    const mine = generation;
    try {
      const created = await post<RomScanJob>("/roms/import-scan", { platformId, extensions });
      if (mine !== generation) return false;
      stop();
      apply(created);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "ROM_SCAN_JOB_ACTIVE") {
        await sync();
        if (active.value) return false;
      }
      throw caught;
    }
  }

  async function cancel(): Promise<void> {
    const current = job.value;
    if (!current || current.status !== "running") return;
    const mine = generation;
    try {
      const next = await post<RomScanJob>(`${JOBS_PATH}/${enc(current.id)}/cancel`);
      if (mine === generation) apply(next);
    } catch (caught) {
      if (mine === generation) notify(errorMessage(caught), "error");
    }
  }

  function dismiss(): void {
    if (!job.value || active.value) return;
    dismissedId.value = job.value.id;
    saveDismissedScanJob(job.value.id);
  }

  return { job, visible, active, connectionError, dialogOpen, start, sync, begin, cancel, dismiss };
});

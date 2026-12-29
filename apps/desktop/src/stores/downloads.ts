import { defineStore } from "pinia";
import { computed, reactive, ref, watch } from "vue";
import {
  ApiError,
  clearSession,
  downloadRequest,
  enc,
  session,
  settings,
} from "../api/client";
import { BrowserStorage } from "../download/browser-storage";
import { isTauri, NativeStorage, nativePersistence } from "../download/native-storage";
import { DownloadQueue, type QueueState } from "../download/queue";
import {
  DownloadError,
  type DownloadApi,
  type DownloadPersistence,
  type RemoteChecksums,
} from "../download/types";

const native = isTauri();
export const browserStorage = native ? null : new BrowserStorage();
export const nativeStorage = native ? new NativeStorage() : null;
const storage = nativeStorage ?? browserStorage!;

const RECORDS_KEY = "emucapsule.downloads";
const persistence: DownloadPersistence = native
  ? nativePersistence
  : {
      async load() {
        return localStorage.getItem(RECORDS_KEY);
      },
      async save(data) {
        localStorage.setItem(RECORDS_KEY, data);
      },
    };

async function request(
  server: string,
  method: "GET" | "POST",
  path: string,
  options: Parameters<typeof downloadRequest>[3] = {},
): Promise<Response> {
  try {
    return await downloadRequest(server, method, path, options);
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    if (error instanceof ApiError) {
      if (error.status === 401) {
        if (server === settings.serverUrl && !session.token) clearSession();
        throw new DownloadError(error.message, "auth", 401);
      }
      throw new DownloadError(error.message, error.status === 0 ? "network" : "http", error.status);
    }
    throw error;
  }
}

const api: DownloadApi = {
  async register(server, romId, signal) {
    const response = await request(server, "POST", "/download/tasks", {
      body: { romId },
      signal,
    });
    return (await response.json()) as { id: string };
  },
  async checksums(server, romId, signal) {
    const response = await request(server, "GET", `/roms/${enc(romId)}/checksums`, { signal });
    return (await response.json()) as RemoteChecksums;
  },
  content(server, romId, headers, signal) {
    return request(server, "GET", `/roms/${enc(romId)}/content`, { headers, signal });
  },
  async registerLink(server, releaseId) {
    const response = await request(server, "POST", "/download/tasks", { body: { releaseId } });
    const registration = (await response.json()) as { id: string };
    const detailResponse = await request(server, "GET", `/download/tasks/${enc(registration.id)}`);
    const detail = (await detailResponse.json()) as {
      primaryCloudLink?: { url: string; password: string | null } | null;
    };
    if (detail.primaryCloudLink) {
      return {
        id: registration.id,
        link: {
          url: detail.primaryCloudLink.url,
          password: detail.primaryCloudLink.password,
        },
      };
    }
    const linksResponse = await request(
      server,
      "GET",
      `/releases/${enc(releaseId)}/cloud-links?pageSize=100`,
    );
    const links = (await linksResponse.json()) as {
      data: Array<{ url: string; password: string | null }>;
    };
    const first = links.data[0];
    return {
      id: registration.id,
      link: first ? { url: first.url, password: first.password } : null,
    };
  },
};

export const useDownloadsStore = defineStore("downloads", () => {
  const owner = ref(false);
  const waitingForOtherTab = ref(false);
  let transitioning = false;

  const queue = new DownloadQueue(
    {
      storage,
      persistence,
      api,
      server: () => settings.serverUrl,
      directory: () => settings.downloadDir,
      tempDirectory: () => settings.downloadTempDir,
      concurrency: () => settings.concurrency,
      enabled: () => owner.value && !!session.token && !transitioning,
    },
    (state) => reactive(state) as QueueState,
  );

  const tasks = computed(() =>
    queue.state.tasks.filter((task) => task.serverUrl === settings.serverUrl),
  );
  const activeCount = computed(
    () =>
      tasks.value.filter((task) =>
        ["downloading", "verifying"].includes(task.status),
      ).length,
  );

  let started = false;
  function activate(): void {
    owner.value = true;
    waitingForOtherTab.value = false;
    void queue.init().catch(() => undefined);
  }

  function start(): void {
    if (started) return;
    started = true;
    if (typeof navigator !== "undefined" && navigator.locks) {
      void navigator.locks.request(
        "emucapsule-download-queue",
        { ifAvailable: true },
        async (lock) => {
          if (lock) {
            activate();
            await new Promise<void>(() => undefined);
          } else {
            waitingForOtherTab.value = true;
            void navigator.locks.request("emucapsule-download-queue", async () => {
              activate();
              await new Promise<void>(() => undefined);
            });
          }
        },
      );
    } else {
      activate();
    }
  }

  let transition = 0;
  watch(
    [() => settings.serverUrl, () => session.token],
    () => {
      transitioning = true;
      const current = ++transition;
      void queue
        .suspend()
        .catch(() => undefined)
        .finally(() => {
          if (current === transition) {
            transitioning = false;
            queue.sessionChanged();
          }
        });
    },
    { flush: "sync" },
  );

  watch(
    [() => settings.downloadDir, () => settings.downloadTempDir, () => settings.concurrency],
    () => queue.settingsChanged(),
    { flush: "post" },
  );

  window.addEventListener("pagehide", () => {
    if (owner.value && queue.state.ready) void queue.flush().catch(() => undefined);
  });

  async function ready(): Promise<DownloadQueue> {
    start();
    if (!owner.value) {
      if (waitingForOtherTab.value) {
        throw new Error("下载队列正在另一个窗口中运行，请在该窗口操作");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!owner.value) throw new Error("下载队列正在初始化，请稍后重试");
    }
    await queue.init();
    return queue;
  }

  return { queue, state: queue.state, tasks, activeCount, owner, waitingForOtherTab, start, ready };
});

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { errorMessage, saveSettings, settings } from "../../api/client";
import Modal from "../../components/Modal.vue";
import { BrowserStorage, directoryLabel, supportsDirectoryPicker } from "../../download/browser-storage";
import { downloadStatusLabels } from "../../download/labels";
import type { DownloadRecord, DownloadStatus } from "../../download/types";
import { copyText, formatDate, formatSize, notify } from "../../labels";
import { browserStorage, nativeStorage, useDownloadsStore } from "../../stores/downloads";

const store = useDownloadsStore();
const filter = ref<"all" | "active" | "completed" | "failed">("all");
const checking = ref(false);
const currentDirectoryError = ref("");
const currentErrorDirectory = ref("");
const confirmClear = ref(false);

const activeStatuses: DownloadStatus[] = ["queued", "downloading", "verifying", "paused", "retrying"];

const visible = computed(() =>
  store.tasks.filter((task) => {
    if (filter.value === "active") return activeStatuses.includes(task.status);
    if (filter.value === "completed") return task.status === "completed";
    if (filter.value === "failed") return task.status === "failed" || task.status === "verification-failed";
    return true;
  }),
);

const directoryErrors = computed(() => {
  const entries = Object.entries(store.state.directoryErrors).map(([directory, error]) => ({
    directory,
    error,
  }));
  if (
    currentDirectoryError.value &&
    !entries.some((entry) => entry.directory === currentErrorDirectory.value)
  ) {
    entries.unshift({ directory: currentErrorDirectory.value, error: currentDirectoryError.value });
  }
  return entries;
});

const counts = computed(() => ({
  all: store.tasks.length,
  active: store.tasks.filter((task) => activeStatuses.includes(task.status)).length,
  completed: store.tasks.filter((task) => task.status === "completed").length,
  failed: store.tasks.filter(
    (task) => task.status === "failed" || task.status === "verification-failed",
  ).length,
}));

async function run(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (caught) {
    notify(errorMessage(caught), "error");
  }
}

async function checkCurrentDirectory(): Promise<void> {
  const directory = settings.downloadDir;
  const temp = settings.downloadTempDir || directory;
  const storage = nativeStorage ?? browserStorage!;
  const failed = await checkOne(storage, directory).then(async (error) => {
    if (error) return { directory, error };
    if (temp === directory) return null;
    const tempError = await checkOne(storage, temp);
    return tempError ? { directory: temp, error: tempError } : null;
  });
  if (directory !== settings.downloadDir || temp !== (settings.downloadTempDir || settings.downloadDir)) {
    return;
  }
  if (!failed) {
    currentDirectoryError.value = "";
    return;
  }
  currentErrorDirectory.value = failed.directory;
  currentDirectoryError.value = failed.error;
}

async function checkOne(
  storage: { checkDirectory(directory: string): Promise<string> },
  directory: string,
): Promise<string> {
  try {
    await storage.checkDirectory(directory);
    return "";
  } catch (caught) {
    return `目录不可写，未开始传输：${errorMessage(caught)}`;
  }
}

async function recheck(): Promise<void> {
  checking.value = true;
  try {
    await checkCurrentDirectory();
    const queue = await store.ready();
    await queue.recheck();
  } catch (caught) {
    notify(errorMessage(caught), "error");
  } finally {
    checking.value = false;
  }
}

async function authorize(directory: string): Promise<void> {
  await run(async () => {
    if (!browserStorage) return;
    await browserStorage.requestPermission(directory);
    await recheck();
  });
}

async function chooseDirectory(): Promise<void> {
  await run(async () => {
    if (!browserStorage) return;
    const directory = await browserStorage.pickDirectory();
    saveSettings({ ...settings, downloadDir: directory });
    await recheck();
  });
}

function percent(task: DownloadRecord): number {
  if (task.status === "completed") return 100;
  if (task.size <= 0) return 0;
  return Math.min(100, Math.floor((task.downloaded / task.size) * 100));
}

function badge(status: DownloadStatus): string {
  if (status === "completed") return "success";
  if (status === "failed" || status === "verification-failed") return "danger";
  if (status === "paused" || status === "retrying") return "warning";
  if (status === "downloading" || status === "verifying") return "accent";
  return "";
}

function location(task: DownloadRecord): string {
  const file = task.localFile;
  if (file && task.status === "completed") {
    if (!file.directory) return `浏览器存储 / ${file.name}`;
    const directory = directoryLabel(file.directory);
    const separator = directory.includes("\\") ? "\\" : "/";
    return `${directory.replace(/[\\/]+$/, "")}${separator}${file.name}`;
  }
  return directoryLabel(task.directory ?? settings.downloadDir);
}

async function saveAs(task: DownloadRecord): Promise<void> {
  await run(async () => {
    if (!(browserStorage instanceof BrowserStorage) || !task.localFile) return;
    const blob = await browserStorage.blob(task.localFile);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = task.localFile.name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
}

async function clear(): Promise<void> {
  confirmClear.value = false;
  await run(() => store.queue.clear());
}

watch(
  [() => settings.downloadDir, () => settings.downloadTempDir, () => store.owner],
  () => {
    void checkCurrentDirectory();
  },
  { immediate: true },
);
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <p class="eyebrow">本机文件</p>
        <h1>下载</h1>
        <p class="muted break">
          下载目录：{{ settings.downloadDir ? directoryLabel(settings.downloadDir) : nativeStorage ? "系统下载目录 / EmuCapsule" : "浏览器存储" }}
          <template v-if="settings.downloadTempDir">
            · 临时目录：{{ directoryLabel(settings.downloadTempDir) }}
          </template>
          · 同时传输 {{ store.activeCount }} / {{ settings.concurrency }}
        </p>
      </div>
      <div class="row">
        <button type="button" :disabled="!store.owner" @click="run(() => store.queue.pauseAll())">全部暂停</button>
        <button type="button" :disabled="!store.owner" @click="run(() => store.queue.resumeAll())">全部继续</button>
        <button
          type="button"
          :disabled="!store.owner || !counts.failed"
          @click="run(() => store.queue.retryFailed())"
        >
          重试失败项
        </button>
      </div>
    </div>

    <div v-if="store.waitingForOtherTab" class="alert error">
      下载队列正在另一个窗口中运行。关闭该窗口后，这里会自动接管。
    </div>
    <div v-if="store.state.persistenceError" class="alert error">
      <span>{{ store.state.persistenceError }}</span>
      <button v-if="store.state.ready" type="button" class="small" @click="recheck">重试保存</button>
    </div>
    <div v-for="item in directoryErrors" :key="item.directory" class="alert error directory-error">
      <div class="grow break">
        <div>{{ item.error }}</div>
        <small>{{ item.directory ? directoryLabel(item.directory) : nativeStorage ? "默认下载目录" : "浏览器存储" }}</small>
      </div>
      <div class="row">
        <button
          v-if="browserStorage && item.directory.startsWith('browser:')"
          type="button"
          class="small"
          @click="authorize(item.directory)"
        >
          授权目录
        </button>
        <button type="button" class="small" :disabled="checking" @click="recheck">重新检查</button>
        <button
          v-if="browserStorage && supportsDirectoryPicker()"
          type="button"
          class="small"
          @click="chooseDirectory"
        >
          选择目录
        </button>
        <RouterLink class="button small-link" to="/settings">下载设置</RouterLink>
      </div>
    </div>

    <div class="section-head">
      <div class="chips">
        <button
          v-for="option in ([
            ['all', '全部'],
            ['active', '未完成'],
            ['completed', '已完成'],
            ['failed', '失败'],
          ] as const)"
          :key="option[0]"
          type="button"
          class="small"
          :class="{ active: filter === option[0] }"
          @click="filter = option[0]"
        >
          {{ option[1] }}（{{ counts[option[0]] }}）
        </button>
      </div>
      <div class="row">
        <button
          type="button"
          class="small ghost"
          :disabled="!store.owner || !counts.completed"
          @click="run(() => store.queue.clear(true))"
        >
          清除已完成记录
        </button>
        <button
          type="button"
          class="small ghost danger-button"
          :disabled="!store.owner || !store.tasks.length"
          @click="confirmClear = true"
        >
          清空队列
        </button>
      </div>
    </div>

    <div v-if="!store.state.ready && !store.waitingForOtherTab && !store.state.persistenceError" class="empty">
      正在加载下载记录…
    </div>
    <div v-else-if="!visible.length" class="empty">
      <h2>{{ store.tasks.length ? "没有符合条件的下载记录" : "下载队列是空的" }}</h2>
      <p>可以在游戏详情页将 ROM 或整包链接加入下载队列。</p>
      <RouterLink class="button" to="/">前往游戏仓库</RouterLink>
    </div>

    <div v-else class="download-list">
      <article v-for="task in visible" :key="task.id" class="panel download-item">
        <div class="row between">
          <div class="grow">
            <div class="row">
              <RouterLink
                v-if="task.gameId"
                :to="`/games/${encodeURIComponent(task.gameId)}`"
                class="download-title break"
              >
                {{ task.gameTitle || task.fileName }}
              </RouterLink>
              <strong v-else class="break">{{ task.gameTitle || task.fileName }}</strong>
              <span class="badge" :class="badge(task.status)">{{ downloadStatusLabels[task.status] }}</span>
            </div>
            <p class="muted small-text break download-meta">
              <template v-if="task.releaseTitle">{{ task.releaseTitle }}</template>
              <template v-if="task.kind === 'rom'">
                <template v-if="task.releaseTitle"> · </template>{{ task.fileName }} · {{ formatSize(task.size) }}
              </template>
            </p>
          </div>

          <div class="row download-actions">
            <button
              v-if="['queued', 'downloading', 'verifying', 'retrying'].includes(task.status)"
              type="button"
              class="small"
              @click="run(() => store.queue.pause(task.id))"
            >
              暂停
            </button>
            <button
              v-if="task.status === 'paused'"
              type="button"
              class="small primary"
              @click="run(() => store.queue.resume(task.id))"
            >
              继续
            </button>
            <button
              v-if="task.status === 'failed' && !task.verifyOnly"
              type="button"
              class="small primary"
              @click="run(() => store.queue.retry(task.id))"
            >
              重试
            </button>
            <button
              v-if="task.status === 'failed' && task.verifyOnly"
              type="button"
              class="small"
              @click="run(() => store.queue.retry(task.id))"
            >
              重新校验
            </button>
            <button
              v-if="task.status === 'completed'"
              type="button"
              class="small"
              @click="run(() => store.queue.verify(task.id))"
            >
              重新校验
            </button>
            <button
              v-if="['completed', 'failed', 'verification-failed', 'paused'].includes(task.status)"
              type="button"
              class="small"
              :class="{ primary: task.status === 'verification-failed' }"
              @click="run(() => store.queue.redownload(task.id))"
            >
              重新下载
            </button>
            <button
              v-if="task.status === 'completed' && browserStorage"
              type="button"
              class="small"
              @click="saveAs(task)"
            >
              另存为
            </button>
            <button
              v-if="task.status === 'completed' && nativeStorage && task.localFile"
              type="button"
              class="small"
              @click="run(() => nativeStorage!.reveal(task.localFile!))"
            >
              打开目录
            </button>
            <button type="button" class="small ghost" @click="run(() => store.queue.remove(task.id))">
              移除
            </button>
          </div>
        </div>

        <template v-if="task.kind === 'rom'">
          <div
            class="progress download-progress"
            role="progressbar"
            :aria-label="`${task.fileName} 下载进度`"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="percent(task)"
          >
            <span :style="{ width: `${percent(task)}%` }"></span>
          </div>
          <div class="row between muted small-text">
            <span>
              {{ formatSize(task.downloaded) }} / {{ formatSize(task.size) }} · {{ percent(task) }}%
              <template v-if="task.status === 'downloading' && store.state.speeds[task.id]">
                · {{ formatSize(store.state.speeds[task.id]) }}/秒
              </template>
            </span>
            <span v-if="task.status === 'completed' && task.verified" class="success-text">
              {{ [task.crc32 ? "CRC32" : "", task.sha1 ? "SHA-1" : ""].filter(Boolean).join("、") }} 校验通过
              <template v-if="task.reused"> · 已复用本机文件</template>
            </span>
          </div>
          <p class="muted small-text break download-meta">
            {{ location(task) }} · {{ formatDate(task.updatedAt) }}
          </p>
        </template>
        <div v-else-if="task.link" class="row between download-link">
          <span class="break grow">{{ task.link.url }}</span>
          <div class="row">
            <button type="button" class="small" @click="copyText(task.link.url, '链接已复制')">复制地址</button>
            <button
              v-if="task.link.password"
              type="button"
              class="small"
              @click="copyText(task.link.password, '提取码已复制')"
            >
              复制提取码
            </button>
          </div>
        </div>
        <p v-if="task.error" class="error-text small-text break download-meta">{{ task.error }}</p>
      </article>
    </div>

    <div class="panel download-future">
      <div class="row between">
        <div>
          <h2>模拟器管理与启动</h2>
          <p class="muted small-text download-meta">此功能预留给第二期，当前版本尚不可用。</p>
        </div>
        <button type="button" disabled>暂未开放</button>
      </div>
    </div>

    <Modal v-if="confirmClear" title="清空下载队列" @close="confirmClear = false">
      <p>将停止当前服务端的全部下载，并移除本机下载记录和未完成的临时文件。已完成的本机文件会保留。</p>
      <div class="form-actions">
        <button type="button" @click="confirmClear = false">取消</button>
        <button type="button" class="danger-button" @click="clear">清空队列</button>
      </div>
    </Modal>
  </section>
</template>

<style scoped>
.download-item {
  margin-bottom: 12px;
}
.download-title {
  font-weight: 650;
  font-size: 15px;
}
.download-meta {
  margin: 6px 0 0;
}
.download-progress {
  margin: 14px 0 7px;
}
.download-link {
  margin-top: 14px;
}
.download-future {
  margin-top: 24px;
}
.directory-error {
  flex-wrap: wrap;
}
.small-link {
  padding: 4px 10px;
  font-size: 12px;
}

@media (max-width: 760px) {
  .download-item > .row.between,
  .directory-error {
    flex-direction: column;
    align-items: stretch;
  }
  .download-item > .row.between > .grow,
  .directory-error > .grow {
    flex: auto;
    width: 100%;
  }
  .download-item .download-progress + .row {
    align-items: flex-start;
  }
}
</style>

<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { REGIONS } from "@emucapsule/shared";
import {
  api,
  errorMessage,
  get,
  getAll,
  logout,
  normalizeServer,
  saveSettings,
  session,
  settings,
} from "../../api/client";
import { fetchHealth } from "../../api/health";
import type { ScrapeSource, ServerSettings } from "../../api/types";
import LoginForm from "../../components/LoginForm.vue";
import MissingRoms from "../../components/MissingRoms.vue";
import { healthLabel } from "../../health-label";
import { label, notify, regionLabels, sourceLabels } from "../../labels";
import { useHealthStore } from "../../stores/health";
import { browserStorage } from "../../stores/downloads";
import { directoryLabel, supportsDirectoryPicker } from "../../download/browser-storage";

async function chooseDirectory(field: "downloadDir" | "downloadTempDir"): Promise<void> {
  if (!browserStorage) return;
  try {
    form.value[field] = await browserStorage.pickDirectory();
    error.value = "";
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === "AbortError") return;
    error.value = errorMessage(caught);
  }
}

async function loadLibrary(): Promise<void> {
  if (!session.token) {
    libraryDir.value = "";
    scanDirs.value = [];
    savedScanDirs.value = [];
    return;
  }
  try {
    const current = await get<ServerSettings>("/settings");
    libraryDir.value = current.libraryDir;
    savedLibraryDir.value = current.libraryDir;
    scanDirs.value = [...(current.romScanDirs ?? [])];
    savedScanDirs.value = [...(current.romScanDirs ?? [])];
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

function normalizeScanDirs(dirs: string[]): string[] {
  return dirs.map((dir) => dir.trim()).filter(Boolean);
}

function addScanDir(): void {
  scanDirs.value = [...scanDirs.value, ""];
}

function removeScanDir(index: number): void {
  scanDirs.value = scanDirs.value.filter((_, item) => item !== index);
}

const health = useHealthStore();
const form = ref({ ...settings });
const libraryDir = ref("");
const savedLibraryDir = ref("");
const scanDirs = ref<string[]>([]);
const savedScanDirs = ref<string[]>([]);
const error = ref("");
const connection = ref("");
const testing = ref(false);
const sources = ref<ScrapeSource[]>([]);

async function loadSources(): Promise<void> {
  if (!session.token) {
    sources.value = [];
    return;
  }
  try {
    sources.value = await getAll<ScrapeSource>("/scrape/sources");
  } catch {
    sources.value = [];
  }
}

async function test(): Promise<void> {
  testing.value = true;
  error.value = "";
  connection.value = "";
  try {
    const base = normalizeServer(form.value.serverUrl);
    const report = await fetchHealth(base);
    connection.value = healthLabel(report, null);
  } catch (caught) {
    connection.value =
      caught instanceof Error && caught.name !== "TypeError" && caught.name !== "TimeoutError"
        ? caught.message
        : "无法连接服务端";
  } finally {
    testing.value = false;
  }
}

async function save(): Promise<void> {
  error.value = "";
  try {
    const previous = settings.serverUrl;
    saveSettings({ ...form.value, concurrency: Number(form.value.concurrency) });
    form.value = { ...settings };
    const nextLibrary = libraryDir.value.trim();
    const nextScanDirs = normalizeScanDirs(scanDirs.value);
    const scanDirsChanged =
      nextScanDirs.length !== savedScanDirs.value.length ||
      nextScanDirs.some((dir, index) => dir !== savedScanDirs.value[index]);
    if (session.token) {
      const body: { libraryDir?: string; romScanDirs?: string[] } = {};
      if (nextLibrary && nextLibrary !== savedLibraryDir.value) body.libraryDir = nextLibrary;
      if (scanDirsChanged) body.romScanDirs = nextScanDirs;
      if (body.libraryDir || body.romScanDirs) {
        const current = await api<ServerSettings>("PATCH", "/settings", { body });
        libraryDir.value = current.libraryDir;
        savedLibraryDir.value = current.libraryDir;
        scanDirs.value = [...(current.romScanDirs ?? [])];
        savedScanDirs.value = [...(current.romScanDirs ?? [])];
      } else {
        scanDirs.value = [...savedScanDirs.value];
      }
    }
    notify(previous !== settings.serverUrl ? "设置已保存，请登录新的服务端" : "设置已保存");
    void health.refresh();
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

async function signOut(): Promise<void> {
  try {
    await logout();
    notify("已退出登录");
  } catch {
    notify("已在本机退出登录");
  }
}

onMounted(() => {
  void loadSources();
  void loadLibrary();
});
watch(() => session.token, () => {
  void loadSources();
  void loadLibrary();
});
</script>

<template>
  <section class="settings-page">
    <div class="page-head">
      <div>
        <p class="eyebrow">本机偏好</p>
        <h1>设置</h1>
        <p class="muted">设置保存在当前设备上。</p>
      </div>
    </div>

    <form class="panel form" @submit.prevent="save">
      <h2>连接与下载</h2>
      <label>
        游戏仓库目录
        <input
          v-model="libraryDir"
          :disabled="!session.token"
          placeholder="登录后可修改服务端仓库目录"
        />
      </label>
      <p class="muted small-text">
        ROM 和媒体文件保存在这个目录。修改后，服务端会把现有文件迁到新目录；新目录必须为空，并且使用绝对路径。
      </p>
      <div class="form-field">
        <span>扫描目录</span>
        <p class="muted small-text">
          主页的「扫描 ROM」会递归扫描这些目录。每条必须是已经存在的绝对路径。文件留在原处，不会复制进仓库。桌面端手填路径，没有系统目录选择器。
        </p>
        <div v-for="(_, index) in scanDirs" :key="index" class="row">
          <input
            v-model="scanDirs[index]"
            class="grow"
            :disabled="!session.token"
            :aria-label="`扫描目录 ${index + 1}`"
            placeholder="例如 /home/user/roms 或 D:\Games\FC"
          />
          <button type="button" :disabled="!session.token" @click="removeScanDir(index)">删除</button>
        </div>
        <p v-if="!scanDirs.length" class="muted">
          {{ session.token ? "尚未添加扫描目录。" : "登录后可维护扫描目录。" }}
        </p>
        <div>
          <button type="button" :disabled="!session.token" @click="addScanDir">添加目录</button>
        </div>
      </div>
      <label>
        服务端地址
        <div class="row">
          <input
            v-model="form.serverUrl"
            class="grow"
            type="url"
            required
            placeholder="http://127.0.0.1:3000"
          />
          <button type="button" :disabled="testing" @click="test">
            {{ testing ? "正在检查…" : "测试连接" }}
          </button>
        </div>
      </label>
      <p v-if="connection" class="muted">{{ connection }}</p>
      <p class="muted small-text">更换服务端地址后需要重新登录。</p>

      <div class="form-field">
        <label for="download-dir">下载目录</label>
        <div class="row">
          <input
            v-if="!browserStorage"
            id="download-dir"
            v-model="form.downloadDir"
            class="grow"
            placeholder="例如 D:\Games\ROMs"
          />
          <template v-else>
            <input
              id="download-dir"
              :value="directoryLabel(form.downloadDir)"
              class="grow"
              readonly
            />
            <button
              v-if="supportsDirectoryPicker()"
              type="button"
              @click="chooseDirectory('downloadDir')"
            >
              选择目录
            </button>
            <button v-if="form.downloadDir" type="button" @click="form.downloadDir = ''">
              使用浏览器存储
            </button>
          </template>
        </div>
        <p class="muted small-text">
          <template v-if="browserStorage">
            浏览器模式可以将文件保存到所选目录或浏览器存储。重新打开浏览器后，可能需要再次授权目录。
          </template>
          <template v-else>留空时使用系统下载目录下的 EmuCapsule。</template>
        </p>
      </div>
      <div class="form-field">
        <label for="download-temp-dir">下载临时目录</label>
        <div class="row">
          <input
            v-if="!browserStorage"
            id="download-temp-dir"
            v-model="form.downloadTempDir"
            class="grow"
            placeholder="留空则使用下载目录"
          />
          <template v-else>
            <input
              id="download-temp-dir"
              :value="form.downloadTempDir ? directoryLabel(form.downloadTempDir) : '与下载目录相同'"
              class="grow"
              readonly
            />
            <button
              v-if="supportsDirectoryPicker()"
              type="button"
              @click="chooseDirectory('downloadTempDir')"
            >
              选择目录
            </button>
            <button v-if="form.downloadTempDir" type="button" @click="form.downloadTempDir = ''">
              与下载目录相同
            </button>
          </template>
        </div>
        <p class="muted small-text">
          未完成的下载先写入临时目录，校验通过后再移到下载目录。已开始的任务继续使用原来的临时目录。
        </p>
      </div>
      <label>
        下载并发数
        <input v-model.number="form.concurrency" type="number" min="1" max="10" step="1" required />
      </label>
      <p class="muted small-text">
        同时下载 1 到 10 个文件。更改下载目录后，已开始的任务仍保存在原目录。
      </p>

      <label>
        偏好地区
        <select v-model="form.preferredRegion">
          <option v-for="region in REGIONS" :key="region" :value="region">
            {{ regionLabels[region] }}
          </option>
        </select>
      </label>
      <p class="muted small-text">仓库和游戏详情会优先显示偏好地区的封面。</p>

      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="form-actions">
        <button
          type="button"
          @click="form = { ...settings }; libraryDir = savedLibraryDir; scanDirs = [...savedScanDirs]; error = ''"
        >
          还原
        </button>
        <button type="submit" class="primary">保存设置</button>
      </div>
    </form>

    <MissingRoms />

    <div class="panel">
      <div class="section-head"><h2>账号</h2></div>
      <div v-if="session.token" class="row between">
        <span>当前用户：<strong>{{ session.username }}</strong></span>
        <button type="button" @click="signOut">退出登录</button>
      </div>
      <LoginForm v-else />
    </div>

    <div class="panel">
      <div class="section-head"><h2>刮削来源</h2></div>
      <div v-if="sources.length" class="settings-sources">
        <div v-for="source in sources" :key="source.id" class="row between">
          <span>{{ label(sourceLabels, source.id) }}</span>
          <span :class="['badge', source.configured ? 'success' : '']">
            {{ source.configured ? "已配置" : "未配置" }}
          </span>
        </div>
      </div>
      <p v-else class="muted">{{ session.token ? "暂时无法读取来源状态" : "登录后可查看来源状态" }}</p>
    </div>
  </section>
</template>

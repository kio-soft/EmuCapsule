<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { REGIONS } from "@emucapsule/shared";
import {
  errorMessage,
  getAll,
  logout,
  normalizeServer,
  saveSettings,
  session,
  settings,
} from "../../api/client";
import { fetchHealth } from "../../api/health";
import type { ScrapeSource } from "../../api/types";
import LoginForm from "../../components/LoginForm.vue";
import { healthLabel } from "../../health-label";
import { label, notify, regionLabels, sourceLabels } from "../../labels";
import { useHealthStore } from "../../stores/health";

const health = useHealthStore();
const form = ref({ ...settings });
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

function save(): void {
  error.value = "";
  try {
    const previous = settings.serverUrl;
    saveSettings({ ...form.value, concurrency: Number(form.value.concurrency) });
    form.value = { ...settings };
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

onMounted(() => void loadSources());
watch(() => session.token, () => void loadSources());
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

      <label>
        下载目录
        <input v-model="form.downloadDir" placeholder="例如 D:\Games\ROMs" />
      </label>
      <label>
        下载并发数
        <input v-model.number="form.concurrency" type="number" min="1" max="10" step="1" required />
      </label>
      <p class="muted small-text">
        下载目录和并发数会保存下来，供后续版本的本机下载队列使用。当前详情页的下载按钮使用浏览器或系统的默认下载位置。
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
        <button type="button" @click="form = { ...settings }; error = ''">还原</button>
        <button type="submit" class="primary">保存设置</button>
      </div>
    </form>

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

<script setup lang="ts">
import { computed, onMounted, watch } from "vue";
import { RouterLink, RouterView, useRoute, useRouter } from "vue-router";
import { session, settings } from "./api/client";
import LoginForm from "./components/LoginForm.vue";
import { toasts } from "./labels";
import { useHealthStore } from "./stores/health";
import { useDownloadsStore } from "./stores/downloads";
import { useRomScanStore } from "./stores/rom-scan";
import { scanPercent, scanStatusLabels } from "./scan-job";

const health = useHealthStore();
const downloads = useDownloadsStore();
downloads.start();
const romScan = useRomScanStore();
romScan.start();
const scanJob = computed(() => (route.name === "library" ? null : romScan.visible));
const scanValue = computed(() => (scanJob.value ? scanPercent(scanJob.value) : null));
const route = useRoute();
const router = useRouter();

onMounted(() => {
  void health.refresh();
});

watch(
  () => session.token,
  (token, previous) => {
    if (!token && previous && route.name !== "login" && route.name !== "settings") {
      void router.replace({ path: "/login", query: { redirect: route.fullPath } });
    }
  },
);

const viewKey = computed(() => `${settings.serverUrl}:${session.revision}`);

function loggedIn(): void {
  const redirect = route.query.redirect;
  void router.replace(
    typeof redirect === "string" && redirect.startsWith("/") && !redirect.startsWith("//")
      ? redirect
      : "/",
  );
}
</script>

<template>
  <div v-if="route.name === 'login'" class="login-page">
    <div class="login-card panel">
      <div class="brand large">
        <span class="brand-mark">时</span>
        <div>
          <strong>时光游戏舱</strong>
          <small>收藏每一个值得重返的世界</small>
        </div>
      </div>
      <h1>登录</h1>
      <LoginForm @success="loggedIn" />
      <p class="muted small-text break">服务端：{{ settings.serverUrl }}</p>
      <RouterLink to="/settings">更改服务端地址</RouterLink>
    </div>
  </div>

  <div v-else class="shell">
    <aside class="sidebar">
      <RouterLink to="/" class="brand">
        <span class="brand-mark">时</span>
        <div>
          <strong>时光游戏舱</strong>
          <small>复古游戏收藏</small>
        </div>
      </RouterLink>
      <nav aria-label="主导航">
        <RouterLink to="/" :class="{ current: route.path === '/' || route.path.startsWith('/games/') }">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" /></svg>
          游戏仓库
        </RouterLink>
        <RouterLink to="/scrape" :class="{ current: route.path === '/scrape' }">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM20 20l-4-4" /></svg>
          刮削管理
        </RouterLink>
        <RouterLink to="/downloads" :class="{ current: route.path === '/downloads' }">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-4-4 4 4 4-4M5 19h14" /></svg>
          下载
          <span v-if="downloads.activeCount" class="badge accent">{{ downloads.activeCount }}</span>
        </RouterLink>
        <RouterLink to="/settings" :class="{ current: route.path === '/settings' }">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6" /></svg>
          设置
        </RouterLink>
      </nav>
      <RouterLink v-if="scanJob" to="/" class="scan-indicator">
        <span class="row between nowrap">
          <strong>ROM 扫描</strong>
          <span class="muted">
            {{ romScan.active && scanValue !== null ? `${scanValue}%` : scanStatusLabels[scanJob.status] }}
          </span>
        </span>
        <span
          v-if="romScan.active"
          :class="['progress', { indeterminate: scanValue === null }]"
          role="progressbar"
          aria-label="ROM 扫描进度"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="scanValue ?? undefined"
        >
          <span :style="scanValue === null ? undefined : { width: `${scanValue}%` }" />
        </span>
        <span class="muted">{{ scanJob.platformName }} · 新建 {{ scanJob.counts.created }}</span>
      </RouterLink>
      <div class="sidebar-footer">
        <div class="health">
          <span :class="['dot', health.report?.status === 'ok' ? 'ok' : health.loading ? '' : 'bad']" />
          <span>{{ health.label }}</span>
        </div>
        <button type="button" class="small ghost" :disabled="health.loading" @click="health.refresh()">
          重新检查
        </button>
        <div v-if="session.username" class="muted small-text">用户：{{ session.username }}</div>
      </div>
    </aside>
    <main class="content">
      <RouterView :key="viewKey" />
    </main>
  </div>

  <div class="toasts" aria-live="polite">
    <div v-for="toast in toasts" :key="toast.id" :class="['toast', toast.kind]">
      {{ toast.text }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { RouterLink, useRoute } from "vue-router";
import type { Paginated, PlatformDto, ScrapeCandidate } from "@emucapsule/shared";
import { api, enc, errorMessage, get, getAll, post } from "../../api/client";
import type {
  GameSummary,
  ScrapeItem,
  ScrapeJob,
  ScrapeJobDetail,
  ScrapeLog,
  ScrapeSchedule,
  ScrapeSource,
} from "../../api/types";
import Pagination from "../../components/Pagination.vue";
import {
  formatDate,
  itemStatusLabels,
  jobStatusLabels,
  label,
  logLabels,
  notify,
  regionLabels,
  scopeLabels,
  sourceLabels,
} from "../../labels";

const route = useRoute();
const sources = ref<ScrapeSource[]>([]);
const platforms = ref<PlatformDto[]>([]);
const selectedSources = ref<string[]>([]);
const scope = ref("game");
const targetId = ref(typeof route.query.gameId === "string" ? route.query.gameId : "");
const gameQuery = ref("");
const gameOptions = ref<GameSummary[]>([]);
const submitting = ref(false);
const error = ref("");

const jobs = ref<ScrapeJobDetail[]>([]);
const jobPage = ref(1);
const jobTotal = ref(0);
const jobStatus = ref("");
const jobSource = ref("");
const selectedJob = ref("");
const detail = ref<ScrapeJobDetail | null>(null);

const items = ref<ScrapeItem[]>([]);
const itemPage = ref(1);
const itemTotal = ref(0);
const logs = ref<ScrapeLog[]>([]);
const logPage = ref(1);
const logTotal = ref(0);
const logLevel = ref("");
const logQuery = ref("");

const schedules = ref<ScrapeSchedule[]>([]);
const cron = ref("0 3 * * *");

const previewSource = ref("");
const previewPlatform = ref("");
const previewQuery = ref("");
const previewResults = ref<ScrapeCandidate[]>([]);
const previewSearched = ref(false);
const previewLoading = ref(false);
const previewError = ref("");

const gameNames = ref<Record<string, string>>({});
const launchboxBusy = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
let refreshing = false;
let jobSequence = 0;

const activeStatuses = ["queued", "running", "retrying", "paused"];

function logText(message: string): string {
  const matches: Record<string, string> = {
    title: "按标题",
    checksum: "按校验和",
    confirmed: "已确认候选",
  };
  return message
    .replace(/^刮削任务状态：([a-z-]+)$/, (_, status: string) =>
      `刮削任务状态：${label(jobStatusLabels, status)}`,
    )
    .replace(/匹配完成（([a-z-]+)）/, (all, by: string) =>
      matches[by] ? `匹配完成（${matches[by]}）` : all,
    );
}

function percent(job: ScrapeJobDetail): number {
  if (job.progress.total === 0) {
    return ["completed", "completed-with-errors"].includes(job.status) ? 100 : 0;
  }
  return Math.round((job.progress.done / job.progress.total) * 100);
}

async function loadSources(): Promise<void> {
  sources.value = await getAll<ScrapeSource>("/scrape/sources");
  selectedSources.value = selectedSources.value.filter((id) =>
    sources.value.some((s) => s.id === id && s.configured),
  );
  if (!selectedSources.value.length) {
    const first = sources.value.find((s) => s.configured);
    if (first) selectedSources.value = [first.id];
  }
  if (!sources.value.some((s) => s.id === previewSource.value && s.configured)) {
    previewSource.value = sources.value.find((s) => s.configured)?.id ?? "";
  }
}

async function searchGames(): Promise<void> {
  try {
    const result = await get<Paginated<GameSummary>>("/games", {
      q: gameQuery.value.trim(),
      pageSize: 100,
    });
    let data = result.data;
    if (scope.value === "game" && targetId.value && !data.some((g) => g.id === targetId.value)) {
      try {
        const current = await get<{ id: string; title: string; platformId: string; releaseYear: number | null }>(
          `/games/${enc(targetId.value)}`,
        );
        data = [{ ...current, coverMediaId: null, releaseCount: 0 }, ...data];
      } catch {
        // 目标不存在时保留搜索结果。
      }
    }
    gameOptions.value = data;
    for (const game of data) gameNames.value[game.id] = game.title;
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

async function loadJobs(): Promise<void> {
  const current = ++jobSequence;
  const result = await get<Paginated<ScrapeJob>>("/scrape/jobs", {
    page: jobPage.value,
    pageSize: 10,
    status: jobStatus.value,
    source: jobSource.value,
  });
  const details = await Promise.all(
    result.data.map((job) => get<ScrapeJobDetail>(`/scrape/jobs/${enc(job.id)}`)),
  );
  if (current !== jobSequence || disposed) return;
  jobs.value = details;
  jobTotal.value = result.meta.total;
  if (!selectedJob.value && details[0]) selectedJob.value = details[0].id;
}

async function loadDetail(): Promise<void> {
  const id = selectedJob.value;
  if (!id) {
    detail.value = null;
    items.value = [];
    logs.value = [];
    return;
  }
  const [job, itemList, logList] = await Promise.all([
    get<ScrapeJobDetail>(`/scrape/jobs/${enc(id)}`),
    get<Paginated<ScrapeItem>>(`/scrape/jobs/${enc(id)}/items`, {
      page: itemPage.value,
      pageSize: 10,
    }),
    get<Paginated<ScrapeLog>>(`/scrape/jobs/${enc(id)}/logs`, {
      page: logPage.value,
      pageSize: 20,
      level: logLevel.value,
      q: logQuery.value.trim(),
      order: "desc",
    }),
  ]);
  if (id !== selectedJob.value || disposed) return;
  detail.value = job;
  items.value = itemList.data;
  itemTotal.value = itemList.meta.total;
  logs.value = logList.data;
  logTotal.value = logList.meta.total;

  const unknown = [
    ...new Set(
      itemList.data
        .map((item) => item.gameId)
        .filter((gid): gid is string => Boolean(gid) && !gameNames.value[gid!]),
    ),
  ];
  await Promise.all(
    unknown.map(async (gid) => {
      try {
        const game = await get<{ title: string }>(`/games/${enc(gid)}`);
        gameNames.value[gid] = game.title;
      } catch {
        gameNames.value[gid] = "已删除的游戏";
      }
    }),
  );
}

async function loadSchedules(): Promise<void> {
  schedules.value = await getAll<ScrapeSchedule>("/scrape/schedules");
}

async function refresh(silent = false): Promise<void> {
  if (silent && refreshing) return;
  refreshing = true;
  try {
    await Promise.all([loadJobs(), loadDetail()]);
    if (!silent) {
      await Promise.all([loadSources(), loadSchedules()]);
    }
    error.value = "";
  } catch (caught) {
    if (!disposed) error.value = errorMessage(caught);
  } finally {
    refreshing = false;
  }
}

function schedulePoll(): void {
  timer = setTimeout(async () => {
    if (disposed) return;
    const active =
      jobs.value.some((j) => activeStatuses.includes(j.status)) ||
      (detail.value !== null && activeStatuses.includes(detail.value.status));
    if (active) await refresh(true);
    if (!disposed) schedulePoll();
  }, 3000);
}

onMounted(async () => {
  try {
    platforms.value = await getAll<PlatformDto>("/platforms");
  } catch (caught) {
    error.value = errorMessage(caught);
  }
  await Promise.all([refresh(), searchGames()]);
  if (!disposed) schedulePoll();
});

onBeforeUnmount(() => {
  disposed = true;
  if (timer) clearTimeout(timer);
});

watch(scope, (next, previous) => {
  if (next === previous) return;
  targetId.value = "";
});

watch(
  () => route.query.gameId,
  (value) => {
    if (typeof value === "string") {
      scope.value = "game";
      // scope 的监听会清空目标，下一轮再设置。
      setTimeout(() => {
        targetId.value = value;
        void searchGames();
      });
    }
  },
);

watch([jobStatus, jobSource], () => {
  if (jobPage.value !== 1) jobPage.value = 1;
  else void runSafe(loadJobs);
});
watch(jobPage, () => void runSafe(loadJobs));

watch(selectedJob, () => {
  itemPage.value = 1;
  logPage.value = 1;
  detail.value = null;
  void runSafe(loadDetail);
});
watch([itemPage, logPage], () => void runSafe(loadDetail));
watch(logLevel, () => {
  if (logPage.value !== 1) logPage.value = 1;
  else void runSafe(loadDetail);
});

async function runSafe(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

function searchLogs(): void {
  if (logPage.value !== 1) logPage.value = 1;
  else void runSafe(loadDetail);
}

const targetValid = computed(
  () => scope.value === "library" || Boolean(targetId.value),
);

function targetIds(): string[] {
  return scope.value === "library" ? [] : [targetId.value];
}

async function trigger(): Promise<void> {
  if (!targetValid.value) {
    notify("请选择要补缺的目标", "error");
    return;
  }
  submitting.value = true;
  const created: ScrapeJob[] = [];
  const failures: string[] = [];
  try {
    for (const source of selectedSources.value) {
      try {
        created.push(
          await post<ScrapeJob>("/scrape/jobs", {
            source,
            scope: scope.value,
            ids: targetIds(),
            mode: "fill-gaps",
          }),
        );
      } catch (caught) {
        failures.push(`${label(sourceLabels, source)}：${errorMessage(caught)}`);
      }
    }
    if (created.length) {
      notify(`已创建 ${created.length} 个刮削任务`);
      selectedJob.value = created[0]!.id;
      jobPage.value = 1;
    }
    await refresh(true);
    if (failures.length) error.value = failures.join("；");
  } finally {
    submitting.value = false;
  }
}

async function createSchedule(): Promise<void> {
  if (!targetValid.value) {
    notify("请选择要补缺的目标", "error");
    return;
  }
  submitting.value = true;
  try {
    for (const source of selectedSources.value) {
      await post("/scrape/schedules", {
        source,
        scope: scope.value,
        ids: targetIds(),
        cron: cron.value.trim(),
      });
    }
    notify("定时补缺计划已创建");
    await loadSchedules();
  } catch (caught) {
    error.value = errorMessage(caught);
    await runSafe(loadSchedules);
  } finally {
    submitting.value = false;
  }
}

async function toggleSchedule(schedule: ScrapeSchedule): Promise<void> {
  await runSafe(async () => {
    await api("PATCH", `/scrape/schedules/${enc(schedule.id)}`, {
      body: { enabled: !schedule.enabled },
    });
    await loadSchedules();
  });
}

async function removeSchedule(schedule: ScrapeSchedule): Promise<void> {
  if (!window.confirm("确定删除这个定时计划吗？")) return;
  await runSafe(async () => {
    await api("DELETE", `/scrape/schedules/${enc(schedule.id)}`);
    await loadSchedules();
    notify("定时计划已删除");
  });
}

async function retry(job: ScrapeJobDetail): Promise<void> {
  await runSafe(async () => {
    await post(`/scrape/jobs/${enc(job.id)}/retry`);
    notify("已重新提交失败内容");
    await refresh(true);
  });
}

async function confirm(item: ScrapeItem, candidate: ScrapeCandidate): Promise<void> {
  await runSafe(async () => {
    await post(
      `/scrape/jobs/${enc(item.jobId)}/items/${enc(item.id)}/confirm`,
      { sourceId: candidate.sourceId },
    );
    notify("已确认候选，任务继续执行");
    await refresh(true);
  });
}

async function importLaunchBox(): Promise<void> {
  launchboxBusy.value = true;
  try {
    await post("/scrape/launchbox/import", {});
    notify("LaunchBox 索引导入已开始");
    for (let i = 0; i < 300 && !disposed; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (disposed) return;
      const state = await get<{ import: { status: string; error: string | null } }>(
        "/scrape/launchbox",
      );
      if (state.import.status === "completed") {
        notify("LaunchBox 索引导入完成");
        break;
      }
      if (state.import.status === "failed") {
        throw new Error(state.import.error || "LaunchBox 索引导入失败");
      }
    }
    await loadSources();
  } catch (caught) {
    error.value = errorMessage(caught);
  } finally {
    launchboxBusy.value = false;
  }
}

async function preview(): Promise<void> {
  previewLoading.value = true;
  previewError.value = "";
  try {
    const result = await post<{ data: ScrapeCandidate[] }>("/scrape/search", {
      source: previewSource.value,
      query: previewQuery.value.trim(),
      ...(previewPlatform.value ? { platformId: previewPlatform.value } : {}),
    });
    previewResults.value = result.data;
    previewSearched.value = true;
  } catch (caught) {
    previewError.value = errorMessage(caught);
    previewResults.value = [];
  } finally {
    previewLoading.value = false;
  }
}

function usePreview(candidate: ScrapeCandidate): void {
  selectedSources.value = [candidate.source];
  scope.value = "game";
  setTimeout(() => {
    targetId.value = "";
    gameQuery.value = candidate.title;
    void searchGames();
    document.getElementById("scrape-trigger")?.scrollIntoView({ behavior: "smooth" });
  });
  notify("已选择该来源，请指定要补缺的游戏");
}
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <p class="eyebrow">资料与媒体</p>
        <h1>刮削管理</h1>
        <p class="muted">从外部资料库补充游戏信息和媒体资源。</p>
      </div>
      <button type="button" @click="refresh()">刷新</button>
    </div>

    <div v-if="error" class="alert error">{{ error }}</div>

    <div class="source-grid">
      <div v-for="source in sources" :key="source.id" class="panel source-card">
        <div class="row between">
          <strong>{{ label(sourceLabels, source.id) }}</strong>
          <span :class="['badge', source.configured ? 'success' : '']">
            {{ source.configured ? "已配置" : "未配置" }}
          </span>
        </div>
        <small class="muted">{{ source.note || (source.configured ? "可以创建刮削任务" : "请在服务端配置") }}</small>
        <button
          v-if="source.id === 'launchbox'"
          type="button"
          class="small"
          :disabled="launchboxBusy"
          @click="importLaunchBox"
        >
          {{ launchboxBusy ? "正在导入…" : source.configured ? "更新索引" : "导入索引" }}
        </button>
      </div>
    </div>

    <div id="scrape-trigger" class="panel">
      <div class="section-head"><h2>触发补缺</h2></div>
      <form class="form" @submit.prevent="trigger">
        <div>
          <div class="field-title">数据来源</div>
          <div class="row">
            <label
              v-for="source in sources"
              :key="source.id"
              :class="['check', 'choice', { disabled: !source.configured }]"
            >
              <input
                v-model="selectedSources"
                type="checkbox"
                :value="source.id"
                :disabled="!source.configured"
              />
              {{ label(sourceLabels, source.id) }}
            </label>
          </div>
        </div>

        <div class="form-grid">
          <label>
            补缺范围
            <select v-model="scope">
              <option value="game">单个游戏</option>
              <option value="platform">按平台</option>
              <option value="library">整个仓库</option>
            </select>
          </label>
          <label v-if="scope === 'platform'">
            平台
            <select v-model="targetId" required>
              <option value="">请选择平台</option>
              <option v-for="p in platforms" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select>
          </label>
          <div v-else-if="scope === 'game'" class="form compact">
            <label>
              游戏
              <select v-model="targetId" required>
                <option value="">请选择游戏</option>
                <option v-for="g in gameOptions" :key="g.id" :value="g.id">{{ g.title }}</option>
              </select>
            </label>
          </div>
        </div>
        <div v-if="scope === 'game'" class="row">
          <input
            v-model="gameQuery"
            class="grow"
            type="search"
            placeholder="输入名称筛选游戏列表"
            aria-label="筛选补缺游戏"
            @keydown.enter.prevent="searchGames"
          />
          <button type="button" @click="searchGames">查找游戏</button>
        </div>

        <div class="row between">
          <div class="row">
            <label class="inline-label">
              定时表达式
              <input v-model="cron" class="cron-input" aria-label="定时表达式" />
            </label>
            <button
              type="button"
              :disabled="submitting || !selectedSources.length || !targetValid || !cron.trim()"
              @click="createSchedule"
            >
              创建定时计划
            </button>
          </div>
          <button
            type="submit"
            class="primary"
            :disabled="submitting || !selectedSources.length || !targetValid"
          >
            {{ submitting ? "正在提交…" : "开始补缺" }}
          </button>
        </div>
      </form>
    </div>

    <div class="panel">
      <div class="section-head">
        <h2>任务列表</h2>
        <div class="row">
          <select v-model="jobStatus" aria-label="任务状态">
            <option value="">全部状态</option>
            <option v-for="(name, key) in jobStatusLabels" :key="key" :value="key">{{ name }}</option>
          </select>
          <select v-model="jobSource" aria-label="任务来源">
            <option value="">全部来源</option>
            <option v-for="s in sources" :key="s.id" :value="s.id">{{ label(sourceLabels, s.id) }}</option>
          </select>
        </div>
      </div>
      <div v-if="jobs.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>来源</th>
              <th>范围</th>
              <th>状态</th>
              <th>进度</th>
              <th>创建时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="job in jobs"
              :key="job.id"
              :class="{ selected: job.id === selectedJob }"
            >
              <td>{{ label(sourceLabels, job.source) }}</td>
              <td>{{ label(scopeLabels, job.scope) }}</td>
              <td><span :class="['badge', `status-${job.status}`]">{{ label(jobStatusLabels, job.status) }}</span></td>
              <td class="progress-cell">
                <div class="progress"><span :style="{ width: `${percent(job)}%` }" /></div>
                <small class="muted">
                  {{ job.progress.done }} / {{ job.progress.total }}
                  <template v-if="job.media.pending"> · {{ job.media.pending }} 个媒体待下载</template>
                </small>
                <small v-if="job.errors.length" class="error-text">{{ job.errors[0] }}</small>
              </td>
              <td>{{ formatDate(job.createdAt) }}</td>
              <td>
                <div class="row nowrap">
                  <button type="button" class="small" @click="selectedJob = job.id">查看</button>
                  <button
                    v-if="job.status === 'failed' || job.status === 'completed-with-errors'"
                    type="button"
                    class="small"
                    @click="retry(job)"
                  >
                    重试
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty">暂无刮削任务</div>
      <Pagination
        v-if="jobTotal > 10"
        :page="jobPage"
        :page-size="10"
        :total="jobTotal"
        @change="jobPage = $event"
      />
    </div>

    <div v-if="detail" class="panel">
      <div class="section-head">
        <div class="row">
          <h2>任务详情</h2>
          <span class="badge">{{ label(sourceLabels, detail.source) }}</span>
          <span :class="['badge', `status-${detail.status}`]">{{ label(jobStatusLabels, detail.status) }}</span>
        </div>
        <small class="muted">
          创建于 {{ formatDate(detail.createdAt) }}
          <template v-if="detail.resumeAt"> · 预计 {{ formatDate(detail.resumeAt) }} 继续</template>
        </small>
      </div>
      <div class="chips">
        <span class="badge success">已保存媒体 {{ detail.media.stored ?? 0 }}</span>
        <span class="badge">待下载 {{ detail.media.pending ?? 0 }}</span>
        <span class="badge warning">缺失 {{ detail.media.missing ?? 0 }}</span>
        <span class="badge danger">失败 {{ detail.media.failed ?? 0 }}</span>
      </div>

      <div class="item-list">
        <div v-for="item in items" :key="item.id" class="scrape-item">
          <div class="row between">
            <RouterLink v-if="item.gameId" :to="`/games/${enc(item.gameId)}`">
              {{ gameNames[item.gameId] || "查看游戏" }}
            </RouterLink>
            <span v-else>未知目标</span>
            <span :class="['badge', `status-${item.status}`]">{{ label(itemStatusLabels, item.status) }}</span>
          </div>
          <p v-if="typeof item.result?.error === 'string'" class="error-text small-text">
            {{ item.result.error }}
          </p>
          <div v-if="item.status === 'awaiting-confirmation'" class="candidates">
            <p class="muted">请选择与这个游戏对应的候选：</p>
            <div v-for="candidate in item.candidates ?? []" :key="candidate.sourceId" class="candidate">
              <div>
                <strong>{{ candidate.title }}</strong>
                <p class="muted small-text">
                  {{ candidate.year ?? "年份未知" }}
                  <template v-if="candidate.region"> · {{ label(regionLabels, candidate.region) }}</template>
                  · 来源编号 {{ candidate.sourceId }}
                </p>
              </div>
              <button type="button" class="small primary" @click="confirm(item, candidate)">确认此候选</button>
            </div>
          </div>
        </div>
      </div>
      <Pagination
        v-if="itemTotal > 10"
        :page="itemPage"
        :page-size="10"
        :total="itemTotal"
        @change="itemPage = $event"
      />

      <div class="section-head log-head">
        <h3>任务日志</h3>
        <form class="row" @submit.prevent="searchLogs">
          <select v-model="logLevel" aria-label="日志级别">
            <option value="">全部级别</option>
            <option v-for="(name, key) in logLabels" :key="key" :value="key">{{ name }}</option>
          </select>
          <input v-model="logQuery" type="search" placeholder="搜索日志" aria-label="搜索日志" />
          <button type="submit">搜索</button>
        </form>
      </div>
      <div v-if="logs.length" class="logs">
        <div v-for="log in logs" :key="log.id" :class="['log', `log-${log.level}`]">
          <time>{{ formatDate(log.createdAt) }}</time>
          <span class="log-level">{{ label(logLabels, log.level) }}</span>
          <span class="break">{{ logText(log.message) }}</span>
        </div>
      </div>
      <div v-else class="empty small-empty">暂无日志</div>
      <Pagination
        v-if="logTotal > 20"
        :page="logPage"
        :page-size="20"
        :total="logTotal"
        @change="logPage = $event"
      />
    </div>

    <div class="panel">
      <div class="section-head"><h2>定时补缺</h2></div>
      <div v-if="schedules.length" class="table-wrap">
        <table>
          <thead>
            <tr><th>来源</th><th>范围</th><th>定时表达式</th><th>下次执行</th><th>状态</th><th>操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="schedule in schedules" :key="schedule.id">
              <td>{{ label(sourceLabels, schedule.source) }}</td>
              <td>{{ label(scopeLabels, schedule.scope) }}</td>
              <td><code>{{ schedule.cron }}</code></td>
              <td>{{ formatDate(schedule.nextRunAt) }}</td>
              <td>{{ schedule.enabled ? "已启用" : "已停用" }}</td>
              <td>
                <div class="row nowrap">
                  <button type="button" class="small" @click="toggleSchedule(schedule)">
                    {{ schedule.enabled ? "停用" : "启用" }}
                  </button>
                  <button type="button" class="small danger-button" @click="removeSchedule(schedule)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="muted">暂无定时计划。默认表达式为每天凌晨 3 点（北京时间）。</p>
    </div>

    <div class="panel">
      <div class="section-head">
        <h2>预览搜索</h2>
        <span class="muted">搜索结果尚未写入仓库</span>
      </div>
      <form class="row" @submit.prevent="preview">
        <select v-model="previewSource" aria-label="预览搜索来源" required>
          <option value="" disabled>请选择来源</option>
          <option v-for="s in sources" :key="s.id" :value="s.id" :disabled="!s.configured">
            {{ label(sourceLabels, s.id) }}
          </option>
        </select>
        <select v-model="previewPlatform" aria-label="预览搜索平台">
          <option value="">全部平台</option>
          <option v-for="p in platforms" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
        <input v-model="previewQuery" class="grow" required placeholder="输入游戏名称" aria-label="预览搜索关键字" />
        <button type="submit" :disabled="previewLoading || !previewSource">
          {{ previewLoading ? "正在搜索…" : "搜索" }}
        </button>
      </form>
      <p v-if="previewError" class="alert error">{{ previewError }}</p>
      <div v-if="previewResults.length" class="candidates">
        <div v-for="candidate in previewResults" :key="candidate.sourceId" class="candidate">
          <div>
            <strong>{{ candidate.title }}</strong>
            <p class="muted small-text">
              {{ platforms.find((p) => p.code === candidate.platformCode)?.name ?? "未知平台" }}
              · {{ candidate.year ?? "年份未知" }}
              <template v-if="candidate.region"> · {{ label(regionLabels, candidate.region) }}</template>
            </p>
          </div>
          <button type="button" class="small" @click="usePreview(candidate)">使用此来源补缺</button>
        </div>
      </div>
      <p v-else-if="previewSearched && !previewError" class="muted">没有找到候选结果。</p>
    </div>
  </section>
</template>

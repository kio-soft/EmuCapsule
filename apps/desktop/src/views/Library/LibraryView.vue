<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import {
  REGIONS,
  VARIANT_TYPES,
  type Paginated,
  type PlatformDto,
} from "@emucapsule/shared";
import { enc, errorMessage, get, getAll, post, settings } from "../../api/client";
import type {
  GameSummary,
  Release,
  RomScanImportResult,
  RomSummary,
  ServerSettings,
} from "../../api/types";
import AuthMedia from "../../components/AuthMedia.vue";
import Modal from "../../components/Modal.vue";
import Pagination from "../../components/Pagination.vue";
import UnattachedRoms from "../../components/UnattachedRoms.vue";
import { label, notify, regionLabels, variantLabels } from "../../labels";

const route = useRoute();
const router = useRouter();

function q(name: string, fallback = ""): string {
  const value = route.query[name];
  return typeof value === "string" ? value : fallback;
}

const platforms = ref<PlatformDto[]>([]);
const games = ref<GameSummary[]>([]);
const total = ref(0);
const loading = ref(false);
const error = ref("");
const keyword = ref(q("q"));
let sequence = 0;
let debounce: ReturnType<typeof setTimeout> | undefined;

const page = computed(() => Math.max(1, Number.parseInt(q("page", "1"), 10) || 1));
const pageSize = computed(() => {
  const size = Number(q("pageSize", "24"));
  return [12, 24, 48, 96].includes(size) ? size : 24;
});
const grouped = computed(() => q("view", "grouped") !== "flat");

const platformMap = computed(() => new Map(platforms.value.map((p) => [p.id, p])));

const groups = computed(() => {
  if (!grouped.value) {
    return games.value.length
      ? [{ id: "all", name: "全部游戏", manufacturer: "", games: games.value }]
      : [];
  }
  const result = new Map<
    string,
    { id: string; name: string; manufacturer: string; games: GameSummary[] }
  >();
  for (const game of games.value) {
    let group = result.get(game.platformId);
    if (!group) {
      const platform = platformMap.value.get(game.platformId);
      group = {
        id: game.platformId,
        name: platform?.name ?? "未知平台",
        manufacturer: platform?.manufacturer ?? "",
        games: [],
      };
      result.set(game.platformId, group);
    }
    group.games.push(game);
  }
  return [...result.values()];
});

function update(changes: Record<string, string | number | undefined>, resetPage = true): void {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(route.query)) {
    if (typeof value === "string" && value) next[key] = value;
  }
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined || value === "") delete next[key];
    else next[key] = String(value);
  }
  if (resetPage) delete next.page;
  if (next.page === "1") delete next.page;
  void router.replace({ query: next });
}

function valueOf(event: Event): string {
  return (event.target as HTMLInputElement | HTMLSelectElement).value;
}

function onSearch(): void {
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(() => update({ q: keyword.value.trim() }), 300);
}

function submitSearch(): void {
  if (debounce) clearTimeout(debounce);
  update({ q: keyword.value.trim() });
}

function reset(): void {
  if (debounce) clearTimeout(debounce);
  keyword.value = "";
  void router.replace({ query: {} });
}

async function load(): Promise<void> {
  const current = ++sequence;
  loading.value = true;
  error.value = "";
  try {
    const [list, data] = await Promise.all([
      getAll<PlatformDto>("/platforms"),
      get<Paginated<GameSummary>>("/games", {
        q: q("q"),
        platformId: q("platformId"),
        region: q("region"),
        variantType: q("variantType"),
        releaseYear: q("releaseYear"),
        developer: q("developer"),
        sort: q("sort", "title-asc"),
        groupBy: grouped.value ? "platform" : undefined,
        preferredRegion: settings.preferredRegion,
        page: page.value,
        pageSize: pageSize.value,
      }),
    ]);
    if (current !== sequence) return;
    platforms.value = list;
    games.value = data.data;
    total.value = data.meta.total;
    const last = Math.max(1, Math.ceil(data.meta.total / pageSize.value));
    if (page.value > last) update({ page: last }, false);
  } catch (caught) {
    if (current === sequence) {
      error.value = errorMessage(caught);
      games.value = [];
      total.value = 0;
    }
  } finally {
    if (current === sequence) loading.value = false;
  }
}

watch(
  () => route.fullPath,
  () => {
    if (route.name !== "library") return;
    keyword.value = q("q");
    void load();
  },
  { immediate: true },
);
watch(() => settings.preferredRegion, () => void load());

onBeforeUnmount(() => {
  if (debounce) clearTimeout(debounce);
  sequence++;
});

const dialog = ref<"game" | "rom" | "external" | null>(null);
const saving = ref(false);
const formError = ref("");
const newGame = ref({ title: "", platformId: "", releaseYear: "" as string | number, description: "" });
const romPlatform = ref("");
const uploaded = ref<RomSummary | null>(null);
const scanDirsReady = ref<boolean | null>(null);
const scanResult = ref<RomScanImportResult | null>(null);
const createdRoms = ref<RomSummary[]>([]);
const selectedCreatedRom = ref("");
const attachReleases = ref<Release[]>([]);
const attachRelease = ref("");
const externalRom = ref({
  fileName: "",
  provider: "baidu",
  url: "",
  password: "",
  note: "",
});

function openDialog(kind: "game" | "rom" | "external"): void {
  dialog.value = kind;
  formError.value = "";
  const platformId = q("platformId") || platforms.value[0]?.id || "";
  newGame.value = { title: "", platformId, releaseYear: "", description: "" };
  romPlatform.value = platformId;
  uploaded.value = null;
  scanDirsReady.value = null;
  scanResult.value = null;
  createdRoms.value = [];
  selectedCreatedRom.value = "";
  if (kind === "rom") void loadScanDirs();
  attachingExisting.value = false;
  mergeDuplicates.value = false;
  releasesLoaded.value = false;
  attachRelease.value = "";
  attachReleases.value = [];
  externalRom.value = {
    fileName: "",
    provider: "baidu",
    url: "",
    password: "",
    note: "",
  };
}

const unattached = ref<InstanceType<typeof UnattachedRoms> | null>(null);
const attachingExisting = ref(false);
const releasesLoaded = ref(false);
const mergeDuplicates = ref(false);

function closeDialog(): void {
  if (saving.value) return;
  const shouldReload = Boolean(uploaded.value || scanResult.value);
  dialog.value = null;
  if (shouldReload) void unattached.value?.load();
}

async function loadScanDirs(): Promise<void> {
  scanDirsReady.value = null;
  formError.value = "";
  try {
    const current = await get<ServerSettings>("/settings");
    if (dialog.value === "rom" && !attachingExisting.value) {
      scanDirsReady.value = (current.romScanDirs ?? []).length > 0;
    }
  } catch (caught) {
    if (dialog.value === "rom" && !attachingExisting.value) {
      formError.value = errorMessage(caught);
    }
  }
}

const attachTarget = computed(() => {
  if (attachingExisting.value || dialog.value === "external") return uploaded.value;
  return createdRoms.value.find((rom) => rom.id === selectedCreatedRom.value) ?? null;
});

async function openAttachExisting(rom: RomSummary, merge = false): Promise<void> {
  openDialog("rom");
  attachingExisting.value = true;
  mergeDuplicates.value = merge;
  romPlatform.value = rom.platformId ?? "";
  uploaded.value = rom;
  try {
    const releases = await getAll<Release>("/releases", { platformId: romPlatform.value });
    if (uploaded.value?.id === rom.id) {
      attachReleases.value = releases;
      releasesLoaded.value = true;
    }
  } catch (caught) {
    formError.value = errorMessage(caught);
  }
}

async function createGame(): Promise<void> {
  saving.value = true;
  formError.value = "";
  try {
    const game = await post<{ id: string }>("/games", {
      title: newGame.value.title.trim(),
      platformId: newGame.value.platformId,
      ...(newGame.value.releaseYear !== ""
        ? { releaseYear: Number(newGame.value.releaseYear) }
        : {}),
      ...(newGame.value.description.trim()
        ? { description: newGame.value.description.trim() }
        : {}),
    });
    dialog.value = null;
    notify("游戏已添加");
    void router.push(`/games/${enc(game.id)}`);
  } catch (caught) {
    formError.value = errorMessage(caught);
  } finally {
    saving.value = false;
  }
}

async function scanRoms(): Promise<void> {
  if (scanDirsReady.value !== true) {
    formError.value = "尚未配置扫描目录。请先到设置页添加扫描目录。";
    return;
  }
  if (!romPlatform.value) {
    formError.value = "请选择平台";
    return;
  }
  saving.value = true;
  formError.value = "";
  try {
    const before = new Set(
      (await getAll<RomSummary>("/roms", { unattached: true, platformId: romPlatform.value })).map(
        (rom) => rom.id,
      ),
    );
    const result = await post<RomScanImportResult>("/roms/import-scan", {
      platformId: romPlatform.value,
    });
    scanResult.value = result;
    const after = await getAll<RomSummary>("/roms", {
      unattached: true,
      platformId: romPlatform.value,
    });
    createdRoms.value = after.filter((rom) => !before.has(rom.id));
    selectedCreatedRom.value = createdRoms.value[0]?.id ?? "";
    await loadAttachReleases();
    void unattached.value?.load();
  } catch (caught) {
    formError.value = errorMessage(caught);
    if (formError.value.includes("扫描目录")) scanDirsReady.value = false;
  } finally {
    saving.value = false;
  }
}

async function loadAttachReleases(): Promise<void> {
  attachReleases.value = await getAll<Release>("/releases", { platformId: romPlatform.value });
  releasesLoaded.value = true;
}

async function addExternalRom(): Promise<void> {
  saving.value = true;
  formError.value = "";
  try {
    uploaded.value = await post<RomSummary>("/roms/external", {
      platformId: romPlatform.value,
      fileName: externalRom.value.fileName.trim(),
      provider: externalRom.value.provider,
      url: externalRom.value.url.trim(),
      ...(externalRom.value.password ? { password: externalRom.value.password } : {}),
      ...(externalRom.value.note.trim() ? { note: externalRom.value.note.trim() } : {}),
    });
    await loadAttachReleases();
  } catch (caught) {
    formError.value = errorMessage(caught);
  } finally {
    saving.value = false;
  }
}

async function attach(): Promise<void> {
  const rom = attachTarget.value;
  if (!rom || !attachRelease.value) return;
  saving.value = true;
  formError.value = "";
  try {
    await post(
      `/releases/${enc(attachRelease.value)}/roms/${enc(rom.id)}`,
      mergeDuplicates.value ? { mergeDuplicates: true } : {},
    );
    notify("ROM 已关联到发行");
    void unattached.value?.load();
    if (scanResult.value && !attachingExisting.value) {
      createdRoms.value = createdRoms.value.filter((item) => item.id !== rom.id);
      selectedCreatedRom.value = createdRoms.value[0]?.id ?? "";
      attachRelease.value = "";
      if (!createdRoms.value.length) dialog.value = null;
    } else {
      dialog.value = null;
    }
  } catch (caught) {
    formError.value = errorMessage(caught);
  } finally {
    saving.value = false;
  }
}

const developer = ref(q("developer"));
watch(
  () => route.query.developer,
  () => {
    developer.value = q("developer");
  },
);
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <p class="eyebrow">我的收藏</p>
        <h1>游戏仓库</h1>
        <p class="muted">{{ total }} 款游戏 · {{ platforms.length }} 个平台</p>
      </div>
      <div class="row">
        <button type="button" @click="openDialog('rom')">扫描 ROM</button>
        <button type="button" @click="openDialog('external')">添加外部 ROM</button>
        <button type="button" class="primary" @click="openDialog('game')">添加游戏</button>
      </div>
    </div>

    <div class="platform-tabs" aria-label="平台筛选">
      <button
        type="button"
        :class="{ active: !q('platformId') }"
        @click="update({ platformId: '' })"
      >
        全部平台
      </button>
      <button
        v-for="platform in platforms"
        :key="platform.id"
        type="button"
        :class="{ active: q('platformId') === platform.id }"
        @click="update({ platformId: platform.id })"
      >
        {{ platform.name }}
      </button>
    </div>

    <div class="panel filters">
      <form class="search-form" @submit.prevent="submitSearch">
        <input
          v-model="keyword"
          type="search"
          placeholder="搜索游戏、简介或开发商"
          aria-label="搜索游戏"
          @input="onSearch"
        />
      </form>
      <select aria-label="地区" :value="q('region')" @change="update({ region: valueOf($event) })">
        <option value="">全部地区</option>
        <option v-for="region in REGIONS" :key="region" :value="region">{{ regionLabels[region] }}</option>
      </select>
      <select
        aria-label="版本类型"
        :value="q('variantType')"
        @change="update({ variantType: valueOf($event) })"
      >
        <option value="">全部版本</option>
        <option v-for="variant in VARIANT_TYPES" :key="variant" :value="variant">
          {{ variantLabels[variant] }}
        </option>
      </select>
      <input
        class="year-input"
        type="number"
        min="0"
        max="9999"
        placeholder="发行年份"
        aria-label="发行年份"
        :value="q('releaseYear')"
        @change="update({ releaseYear: valueOf($event) })"
      />
      <input
        v-model="developer"
        class="developer-input"
        placeholder="开发商"
        aria-label="开发商"
        @change="update({ developer: developer.trim() })"
      />
      <select aria-label="排序" :value="q('sort', 'title-asc')" @change="update({ sort: valueOf($event) })">
        <option value="title-asc">名称升序</option>
        <option value="title-desc">名称降序</option>
        <option value="year-desc">年份从新到旧</option>
        <option value="year-asc">年份从旧到新</option>
        <option value="created-desc">最近添加</option>
        <option value="created-asc">最早添加</option>
        <option value="updated-desc">最近更新</option>
      </select>
      <select
        aria-label="展示方式"
        :value="grouped ? 'grouped' : 'flat'"
        @change="update({ view: valueOf($event) === 'flat' ? 'flat' : '' })"
      >
        <option value="grouped">按平台分组</option>
        <option value="flat">统一排序</option>
      </select>
      <button type="button" class="ghost" @click="reset">重置</button>
    </div>

    <div v-if="error" class="alert error">
      {{ error }}
      <button type="button" @click="load">重试</button>
    </div>
    <div v-else-if="loading && !games.length" class="empty">正在加载游戏…</div>
    <div v-else-if="!games.length" class="empty">
      <h2>没有找到游戏</h2>
      <p>调整搜索或筛选条件，或者添加一款新游戏。</p>
    </div>

    <div :class="{ refreshing: loading }">
      <section v-for="group in groups" :key="group.id" class="platform-group">
        <div class="section-head">
          <div class="row">
            <h2>{{ group.name }}</h2>
            <span v-if="group.manufacturer" class="muted">{{ group.manufacturer }}</span>
            <span class="badge">本页 {{ group.games.length }} 款</span>
          </div>
          <button
            v-if="grouped && !q('platformId')"
            type="button"
            class="ghost"
            @click="update({ platformId: group.id })"
          >
            只看此平台
          </button>
        </div>
        <div class="game-grid">
          <RouterLink
            v-for="game in group.games"
            :key="game.id"
            :to="`/games/${enc(game.id)}`"
            class="game-card"
          >
            <div class="game-cover">
              <AuthMedia
                :media-id="game.coverMediaId"
                :alt="game.title"
                :fallback="platformMap.get(game.platformId)?.name ?? '暂无封面'"
              />
              <span class="cover-platform">{{ platformMap.get(game.platformId)?.name }}</span>
            </div>
            <div class="game-info">
              <strong :title="game.title">{{ game.title }}</strong>
              <span class="muted">
                {{ game.releaseYear ?? "年份未知" }} · {{ game.releaseCount }} 个发行
              </span>
            </div>
          </RouterLink>
        </div>
      </section>
    </div>

    <Pagination
      v-if="total > 0"
      :page="page"
      :page-size="pageSize"
      :total="total"
      :sizes="[12, 24, 48, 96]"
      :disabled="loading"
      @change="update({ page: $event }, false)"
      @size="update({ pageSize: $event })"
    />

    <UnattachedRoms ref="unattached" :platforms="platformMap" @attach="openAttachExisting" />

    <Modal v-if="dialog === 'game'" title="添加游戏" @close="closeDialog">
      <form class="form" @submit.prevent="createGame">
        <label>游戏标题<input v-model="newGame.title" required maxlength="500" /></label>
        <label>
          平台
          <select v-model="newGame.platformId" required>
            <option v-for="p in platforms" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </label>
        <label>发行年份<input v-model="newGame.releaseYear" type="number" min="0" max="9999" /></label>
        <label>简介<textarea v-model="newGame.description" rows="4" /></label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="closeDialog">取消</button>
          <button type="submit" class="primary" :disabled="saving">保存</button>
        </div>
      </form>
    </Modal>

    <Modal
      v-if="dialog === 'rom' || dialog === 'external'"
      :title="
        attachingExisting ? '关联 ROM' : dialog === 'external' ? '添加外部 ROM' : '扫描 ROM'
      "
      @close="closeDialog"
    >
      <form
        v-if="!scanResult && !uploaded && dialog === 'rom'"
        class="form"
        @submit.prevent="scanRoms"
      >
        <p v-if="scanDirsReady === null && !formError" class="muted small-text">正在读取扫描目录…</p>
        <p v-else-if="scanDirsReady === false" class="muted">
          尚未配置扫描目录。请先到
          <RouterLink to="/settings" @click="closeDialog">设置</RouterLink>
          页添加要扫描的绝对路径。
        </p>
        <p v-else-if="scanDirsReady" class="muted small-text">
          将按设置页已保存的扫描目录导入 ROM。文件留在原处，不会复制进仓库。
        </p>
        <label>
          平台
          <select v-model="romPlatform" required :disabled="scanDirsReady !== true">
            <option v-for="p in platforms" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </label>
        <p v-if="formError" class="alert error">
          {{ formError }}
          <button
            v-if="scanDirsReady === null"
            type="button"
            :disabled="saving"
            @click="loadScanDirs"
          >
            重试
          </button>
        </p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="closeDialog">取消</button>
          <button type="submit" class="primary" :disabled="saving || scanDirsReady !== true">
            {{ saving ? "正在扫描…" : "开始扫描" }}
          </button>
        </div>
      </form>
      <form v-else-if="!uploaded && dialog === 'external'" class="form" @submit.prevent="addExternalRom">
        <p class="muted small-text">登记还没有放进仓库、只保存在网盘上的 ROM。</p>
        <label>
          平台
          <select v-model="romPlatform" required>
            <option v-for="p in platforms" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </label>
        <label>文件名<input v-model="externalRom.fileName" required maxlength="500" /></label>
        <label>
          网盘
          <select v-model="externalRom.provider">
            <option value="ctfile">城通网盘</option>
            <option value="baidu">百度网盘</option>
            <option value="tianyi">天翼云盘</option>
            <option value="115">115 网盘</option>
          </select>
        </label>
        <label>链接地址<input v-model="externalRom.url" type="url" required /></label>
        <label>提取码<input v-model="externalRom.password" /></label>
        <label>备注<input v-model="externalRom.note" /></label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="closeDialog">取消</button>
          <button type="submit" class="primary" :disabled="saving">
            {{ saving ? "正在添加…" : "添加" }}
          </button>
        </div>
      </form>
      <div v-else-if="scanResult && !attachingExisting" class="form">
        <p>
          扫描完成。检查了 {{ scanResult.scanned }} 个文件，新建 {{ scanResult.created }} 条记录，补记
          {{ scanResult.fileNamesAdded }} 个文件名。
        </p>
        <div v-if="scanResult.skipped.length">
          <p class="muted small-text">跳过 {{ scanResult.skipped.length }} 项：</p>
          <ul class="delete-list">
            <li v-for="item in scanResult.skipped" :key="`${item.path}:${item.reason}`" class="break">
              {{ item.path }} · {{ item.reason }}
            </li>
          </ul>
        </div>
        <div v-if="scanResult.failed.length">
          <p class="muted small-text">失败 {{ scanResult.failed.length }} 项：</p>
          <ul class="delete-list">
            <li v-for="item in scanResult.failed" :key="`${item.path}:${item.reason}`" class="break">
              {{ item.path }} · {{ item.reason }}
            </li>
          </ul>
        </div>
        <p v-if="createdRoms.length" class="muted small-text">
          新建的未关联 ROM 可以挂到发行，也可以留在「未关联的 ROM」。
        </p>
        <p v-else class="muted small-text">
          这次没有新建未关联 ROM。已入库的记录会保留在「未关联的 ROM」或原有发行中。
        </p>
        <template v-if="createdRoms.length">
          <label>
            新建的 ROM
            <select v-model="selectedCreatedRom">
              <option v-for="rom in createdRoms" :key="rom.id" :value="rom.id">
                {{ rom.fileName }}
              </option>
            </select>
          </label>
          <p v-if="releasesLoaded && !attachReleases.length" class="muted small-text">
            这个平台还没有发行。ROM 会保留在仓库主页的「未关联的 ROM」中。
          </p>
          <label>
            关联到发行
            <select v-model="attachRelease">
              <option value="">请选择发行</option>
              <option v-for="r in attachReleases" :key="r.id" :value="r.id">
                {{ r.title }}（{{ label(regionLabels, r.region) }} · {{ label(variantLabels, r.variantType) }}）
              </option>
            </select>
          </label>
        </template>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="closeDialog">完成</button>
          <button
            v-if="createdRoms.length"
            type="button"
            class="primary"
            :disabled="saving || !attachRelease || !selectedCreatedRom"
            @click="attach"
          >
            关联
          </button>
        </div>
      </div>
      <div v-else-if="uploaded" class="form">
        <p>
          <template v-if="!attachingExisting">外部 ROM 已登记。</template>
          <strong>{{ uploaded.fileName }}</strong>
        </p>
        <p v-if="mergeDuplicates" class="muted small-text">
          关联后，内容相同且没有媒体和网盘链接的重复记录会被合并。
        </p>
        <p v-if="releasesLoaded && !attachReleases.length" class="muted small-text">
          这个平台还没有发行。ROM 会保留在仓库主页的「未关联的 ROM」中。
        </p>
        <label>
          关联到发行
          <select v-model="attachRelease">
            <option value="">请选择发行</option>
            <option v-for="r in attachReleases" :key="r.id" :value="r.id">
              {{ r.title }}（{{ label(regionLabels, r.region) }} · {{ label(variantLabels, r.variantType) }}）
            </option>
          </select>
        </label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="closeDialog">
            {{ attachingExisting ? "取消" : "完成" }}
          </button>
          <button type="button" class="primary" :disabled="saving || !attachRelease" @click="attach">
            关联
          </button>
        </div>
      </div>
    </Modal>
  </section>
</template>

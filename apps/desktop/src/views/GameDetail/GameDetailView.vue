<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { MEDIA_TYPES, REGIONS, VARIANT_TYPES, type PlatformDto } from "@emucapsule/shared";
import { api, enc, errorMessage, get, getAll, post, settings } from "../../api/client";
import type {
  CloudLink,
  GameDetail,
  Media,
  Release,
  ReleaseDetail,
  RomSummary,
} from "../../api/types";
import AuthMedia from "../../components/AuthMedia.vue";
import CloudLinks from "../../components/CloudLinks.vue";
import MediaCarousel from "../../components/MediaCarousel.vue";
import Modal from "../../components/Modal.vue";
import { available, gameCover, releaseMedia } from "../../covers";
import { downloadRom } from "../../downloads";
import {
  fieldLabels,
  formatDate,
  formatSize,
  label,
  mediaLabels,
  mediaStatusLabels,
  notify,
  regionLabels,
  sourceLabels,
  variantLabels,
} from "../../labels";

const route = useRoute();
const router = useRouter();

const game = ref<GameDetail | null>(null);
const platform = ref<PlatformDto | null>(null);
const releases = ref<ReleaseDetail[]>([]);
const media = ref<Media[]>([]);
const links = ref<CloudLink[]>([]);
const loading = ref(false);
const error = ref("");
const downloading = ref(new Set<string>());
let sequence = 0;

const gameId = computed(() => String(route.params.id ?? ""));

async function load(): Promise<void> {
  const current = ++sequence;
  loading.value = true;
  error.value = "";
  try {
    const id = gameId.value;
    const detail = await get<GameDetail>(`/games/${enc(id)}`);
    if (current !== sequence) return;
    if (detail.id !== id) {
      await router.replace({ path: `/games/${enc(detail.id)}`, query: route.query });
      return;
    }
    const [plat, releaseList, gameMedia] = await Promise.all([
      get<PlatformDto>(`/platforms/${enc(detail.platformId)}`),
      getAll<Release>(`/games/${enc(id)}/releases`),
      getAll<Media>("/media", { ownerType: "game", ownerId: id }),
    ]);
    const releaseData = await Promise.all(
      releaseList.map(async (release) => {
        const [full, releaseMediaList, releaseLinks] = await Promise.all([
          get<ReleaseDetail>(`/releases/${enc(release.id)}`),
          getAll<Media>("/media", { ownerType: "release", ownerId: release.id }),
          getAll<CloudLink>(`/releases/${enc(release.id)}/cloud-links`),
        ]);
        return { full, media: releaseMediaList, links: releaseLinks };
      }),
    );
    const romIds = [...new Set(releaseData.flatMap((r) => r.full.roms.map((rom) => rom.id)))];
    const romData = await Promise.all(
      romIds.map(async (romId) => {
        const [romMedia, romLinks] = await Promise.all([
          getAll<Media>("/media", { ownerType: "rom", ownerId: romId }),
          getAll<CloudLink>(`/roms/${enc(romId)}/cloud-links`),
        ]);
        return { media: romMedia, links: romLinks };
      }),
    );
    if (current !== sequence) return;
    game.value = detail;
    platform.value = plat;
    const priority: Record<string, number> = {
      original: 0,
      revision: 1,
      translation: 2,
    };
    releases.value = releaseData
      .map((r) => r.full)
      .sort(
        (a, b) =>
          (priority[a.variantType] ?? 3) - (priority[b.variantType] ?? 3),
      );
    media.value = [
      ...gameMedia,
      ...releaseData.flatMap((r) => r.media),
      ...romData.flatMap((r) => r.media),
    ];
    links.value = [
      ...releaseData.flatMap((r) => r.links),
      ...romData.flatMap((r) => r.links),
    ];
  } catch (caught) {
    if (current === sequence) error.value = errorMessage(caught);
  } finally {
    if (current === sequence) loading.value = false;
  }
}

watch(
  gameId,
  () => {
    game.value = null;
    void load();
  },
  { immediate: true },
);

const cover = computed(() => gameCover(media.value, settings.preferredRegion));

const owners = computed(() => {
  const result: Record<string, string> = {};
  if (game.value) result[game.value.id] = "游戏通用";
  for (const release of releases.value) {
    result[release.id] = `${release.title}（${label(regionLabels, release.region)}）`;
    for (const rom of release.roms) result[rom.id] = rom.fileName;
  }
  return result;
});

const carouselMedia = computed(() => {
  const order: Record<string, number> = {
    screenshot: 0,
    title_screen: 1,
    cover: 2,
    fanart: 3,
    video: 4,
  };
  return [...media.value].sort(
    (a, b) => (order[a.mediaType] ?? 10) - (order[b.mediaType] ?? 10),
  );
});

const missingTypes = computed(() =>
  MEDIA_TYPES.filter(
    (type) => !media.value.some((m) => m.mediaType === type && available(m)),
  ),
);
const problemMedia = computed(() =>
  media.value.filter((m) => m.status === "failed" || m.status === "pending"),
);

function releaseLinks(id: string): CloudLink[] {
  return links.value.filter((link) => link.releaseId === id);
}
function romLinks(id: string): CloudLink[] {
  return links.value.filter((link) => link.romId === id);
}
function baseTitle(id: string | null): string {
  return releases.value.find((r) => r.id === id)?.title ?? "未知发行";
}

function back(): void {
  if (window.history.state?.back) router.back();
  else void router.push("/");
}

async function download(rom: RomSummary): Promise<void> {
  if (downloading.value.has(rom.id)) return;
  downloading.value.add(rom.id);
  try {
    await downloadRom(rom.id);
    notify(`已开始下载 ${rom.fileName}`);
  } catch (caught) {
    notify(errorMessage(caught), "error");
  } finally {
    downloading.value.delete(rom.id);
  }
}

const dialog = ref<"edit" | "release" | "attach" | "link" | null>(null);
const saving = ref(false);
const formError = ref("");
const edit = ref({
  title: "",
  description: "",
  developer: "",
  publisher: "",
  releaseYear: "" as string | number,
});

function openEdit(): void {
  if (!game.value) return;
  edit.value = {
    title: game.value.title,
    description: game.value.description ?? "",
    developer: game.value.developer ?? "",
    publisher: game.value.publisher ?? "",
    releaseYear: game.value.releaseYear ?? "",
  };
  formError.value = "";
  dialog.value = "edit";
}

async function perform(action: () => Promise<void>, message: string): Promise<void> {
  saving.value = true;
  formError.value = "";
  try {
    await action();
    dialog.value = null;
    notify(message);
    await load();
  } catch (caught) {
    formError.value = errorMessage(caught);
  } finally {
    saving.value = false;
  }
}

function saveEdit(): Promise<void> {
  return perform(async () => {
    const current = game.value!;
    const next = {
      title: edit.value.title.trim(),
      description: edit.value.description.trim() || null,
      developer: edit.value.developer.trim() || null,
      publisher: edit.value.publisher.trim() || null,
      releaseYear: edit.value.releaseYear === "" ? null : Number(edit.value.releaseYear),
    };
    const patch: Record<string, unknown> = {};
    for (const key of Object.keys(next) as Array<keyof typeof next>) {
      if (next[key] !== current[key]) patch[key] = next[key];
    }
    if (Object.keys(patch).length > 0) {
      await api("PATCH", `/games/${enc(current.id)}`, { body: patch });
    }
  }, "游戏资料已保存");
}

const newRelease = ref({
  title: "",
  region: "cn",
  variantType: "original",
  baseReleaseId: "",
  language: "",
});

function openRelease(): void {
  newRelease.value = {
    title: game.value?.title ?? "",
    region: settings.preferredRegion,
    variantType: "original",
    baseReleaseId: "",
    language: "",
  };
  formError.value = "";
  dialog.value = "release";
}

function createRelease(): Promise<void> {
  return perform(async () => {
    await post(`/games/${enc(gameId.value)}/releases`, {
      title: newRelease.value.title.trim(),
      region: newRelease.value.region,
      variantType: newRelease.value.variantType,
      ...(newRelease.value.baseReleaseId ? { baseReleaseId: newRelease.value.baseReleaseId } : {}),
      ...(newRelease.value.language.trim() ? { language: newRelease.value.language.trim() } : {}),
    });
  }, "发行已创建");
}

const targetRelease = ref<ReleaseDetail | null>(null);
const romQuery = ref("");
const romOptions = ref<RomSummary[]>([]);
const selectedRom = ref("");
const discNumber = ref<string | number>("");
const uploadFile = ref<File | null>(null);
const attachMode = ref<"existing" | "upload">("existing");

async function searchRoms(): Promise<void> {
  if (!game.value || !targetRelease.value) return;
  try {
    const result = await get<{ data: RomSummary[] }>("/roms", {
      platformId: game.value.platformId,
      q: romQuery.value.trim(),
      pageSize: 100,
    });
    const attached = new Set(targetRelease.value.roms.map((r) => r.id));
    romOptions.value = result.data.filter((r) => !attached.has(r.id));
    selectedRom.value = romOptions.value[0]?.id ?? "";
    if (!romQuery.value.trim() && romOptions.value.length === 0) {
      attachMode.value = "upload";
    }
  } catch (caught) {
    formError.value = errorMessage(caught);
  }
}

function openAttach(release: ReleaseDetail): void {
  targetRelease.value = release;
  romQuery.value = "";
  romOptions.value = [];
  selectedRom.value = "";
  discNumber.value = "";
  uploadFile.value = null;
  attachMode.value = "existing";
  formError.value = "";
  dialog.value = "attach";
  void searchRoms();
}

function attachRom(): Promise<void> {
  return perform(async () => {
    const release = targetRelease.value!;
    let romId = selectedRom.value;
    if (attachMode.value === "upload") {
      if (!uploadFile.value) throw new Error("请选择 ROM 文件");
      const body = new FormData();
      body.append("platformId", game.value!.platformId);
      body.append("file", uploadFile.value);
      const uploaded = await post<RomSummary>("/roms", body);
      romId = uploaded.id;
      // 若后续关联失败，重试时使用已上传的记录。
      attachMode.value = "existing";
      romOptions.value = [uploaded, ...romOptions.value];
      selectedRom.value = uploaded.id;
    }
    if (!romId) throw new Error("请选择 ROM");
    await post(`/releases/${enc(release.id)}/roms/${enc(romId)}`, {
      ...(discNumber.value !== "" ? { discNumber: Number(discNumber.value) } : {}),
    });
  }, "ROM 已关联");
}

const linkTarget = ref<{ type: "release" | "rom"; id: string; name: string } | null>(null);
const newLink = ref({ provider: "baidu", url: "", password: "", note: "", isPrimary: false });

function openLink(type: "release" | "rom", id: string, name: string): void {
  linkTarget.value = { type, id, name };
  newLink.value = { provider: "baidu", url: "", password: "", note: "", isPrimary: false };
  formError.value = "";
  dialog.value = "link";
}

function createLink(): Promise<void> {
  return perform(async () => {
    const target = linkTarget.value!;
    await post("/cloud-links", {
      ownerType: target.type,
      ownerId: target.id,
      provider: newLink.value.provider,
      url: newLink.value.url.trim(),
      ...(newLink.value.password ? { password: newLink.value.password } : {}),
      ...(newLink.value.note.trim() ? { note: newLink.value.note.trim() } : {}),
      isPrimary: newLink.value.isPrimary,
    });
  }, "网盘链接已添加");
}

const mediaInput = ref<HTMLInputElement | null>(null);
const uploadType = ref("cover");

async function uploadMedia(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || !game.value) return;
  try {
    const body = new FormData();
    body.append("ownerType", "game");
    body.append("ownerId", game.value.id);
    body.append("mediaType", uploadType.value);
    body.append("file", file);
    await post("/media", body);
    notify("媒体已上传");
    await load();
  } catch (caught) {
    notify(errorMessage(caught), "error");
  }
}

function close(): void {
  if (!saving.value) dialog.value = null;
}

const dialogTitle = computed(() => {
  switch (dialog.value) {
    case "edit":
      return "编辑游戏资料";
    case "release":
      return "新建发行";
    case "attach":
      return "添加 ROM";
    case "link":
      return "添加网盘链接";
    default:
      return "";
  }
});
</script>

<template>
  <section>
    <div class="breadcrumb">
      <button type="button" class="ghost" @click="back">← 返回</button>
      <RouterLink to="/">游戏仓库</RouterLink>
      <span v-if="platform" class="muted">/ {{ platform.name }}</span>
    </div>

    <div v-if="error" class="alert error">
      {{ error }}
      <button type="button" @click="load">重试</button>
    </div>
    <div v-if="loading && !game" class="empty">正在加载游戏详情…</div>

    <template v-if="game">
      <div class="detail-hero panel">
        <div class="detail-cover">
          <AuthMedia
            :media-id="cover?.id"
            :alt="game.title"
            :fallback="platform?.name ?? '暂无封面'"
            eager
          />
        </div>
        <div class="detail-main">
          <div class="row">
            <span class="badge accent">{{ platform?.name }}</span>
            <span v-if="game.releaseYear" class="badge">{{ game.releaseYear }}</span>
            <span class="badge">{{ releases.length }} {{ game.catalogKey ? "个 ROM 条目" : "个发行" }}</span>
          </div>
          <h1>{{ game.title }}</h1>
          <dl class="metadata">
            <div><dt>开发商</dt><dd>{{ game.developer || "未知" }}</dd></div>
            <div><dt>发行商</dt><dd>{{ game.publisher || "未知" }}</dd></div>
            <div><dt>发行年份</dt><dd>{{ game.releaseYear ?? "未知" }}</dd></div>
            <div><dt>更新时间</dt><dd>{{ formatDate(game.updatedAt) }}</dd></div>
          </dl>
          <p class="description">{{ game.description || "暂无游戏简介。" }}</p>
          <p v-if="game.userEditedFields.length" class="muted small-text">
            手工编辑并锁定：{{ game.userEditedFields.map((f) => label(fieldLabels, f)).join("、") }}
          </p>
          <div class="row actions">
            <button
              v-if="releases.some((r) => r.roms.some((rom) => rom.hasFile !== false))"
              type="button"
              class="primary"
              @click="download(releases.flatMap((r) => r.roms).find((rom) => rom.hasFile !== false)!)"
            >
              下载 ROM
            </button>
            <button type="button" @click="openEdit">编辑资料</button>
            <RouterLink class="button" :to="{ path: '/scrape', query: { gameId: game.id } }">
              刮削补缺
            </RouterLink>
            <button type="button" class="ghost" :disabled="loading" @click="load">刷新</button>
          </div>
        </div>
      </div>

      <div class="section-head releases-head">
        <h2>{{ game.catalogKey ? `ROM 列表（${releases.length}）` : "发行与文件" }}</h2>
        <button type="button" @click="openRelease">新建发行</button>
      </div>

      <div v-if="!releases.length" class="empty">
        <h2>还没有发行</h2>
        <p>创建发行后可以关联 ROM 和网盘链接。</p>
        <button type="button" class="primary" @click="openRelease">新建发行</button>
      </div>

      <article v-for="release in releases" :key="release.id" class="panel release">
        <div class="release-head">
          <div class="release-cover">
            <AuthMedia
              :media-id="releaseMedia(media, release, 'cover')?.id"
              :alt="`${release.title} 封面`"
              :fallback="platform?.name ?? '暂无封面'"
            />
          </div>
          <div class="grow">
            <div class="row">
              <h3>{{ release.title }}</h3>
              <span class="badge">{{ label(regionLabels, release.region) }}</span>
              <span class="badge">{{ label(variantLabels, release.variantType) }}</span>
            </div>
            <p v-if="release.baseReleaseId" class="muted">依据：{{ baseTitle(release.baseReleaseId) }}</p>
            <p v-if="release.language || release.revision" class="muted">
              <template v-if="release.language">语言：{{ release.language }}</template>
              <template v-if="release.language && release.revision"> · </template>
              <template v-if="release.revision">修订：{{ release.revision }}</template>
            </p>
          </div>
          <div class="row">
            <button type="button" class="small" @click="openLink('release', release.id, release.title)">
              添加整包链接
            </button>
            <button type="button" class="small" @click="openAttach(release)">添加 ROM</button>
          </div>
        </div>

        <p
          v-if="game.catalogKey && !release.roms.length && !releaseLinks(release.id).length"
          class="muted release-empty"
        >
          待补充 ROM 或网盘
        </p>
        <template v-else>
          <div class="subsection">
            <h4>整包网盘链接</h4>
            <CloudLinks v-if="releaseLinks(release.id).length" :links="releaseLinks(release.id)" />
            <p v-else class="muted">暂无整包网盘链接</p>
          </div>

          <div class="subsection">
            <h4>ROM 文件（{{ release.roms.length }}）</h4>
            <p v-if="!release.roms.length" class="muted">
              这个发行还没有关联 ROM，可以上传 ROM，或添加整包网盘链接。
            </p>
            <div v-for="rom in release.roms" :key="rom.id" class="rom">
              <div class="rom-head">
                <div class="grow">
                  <div class="row">
                    <span v-if="rom.discNumber" class="badge accent">第 {{ rom.discNumber }} 碟</span>
                    <strong class="break">{{ rom.fileName }}</strong>
                  </div>
                  <p class="muted small-text">
                    {{ formatSize(rom.size) }}
                    <template v-if="rom.sha1"> · <span :title="rom.sha1">SHA-1 {{ rom.sha1.slice(0, 12) }}</span></template>
                  </p>
                </div>
                <div class="row">
                  <button type="button" class="small ghost" @click="openLink('rom', rom.id, rom.fileName)">
                    添加链接
                  </button>
                  <button
                    type="button"
                    class="small primary"
                    :disabled="rom.hasFile === false || downloading.has(rom.id)"
                    @click="download(rom)"
                  >
                    {{ rom.hasFile === false ? "无本地文件" : downloading.has(rom.id) ? "正在下载…" : "下载" }}
                  </button>
                </div>
              </div>
              <CloudLinks v-if="romLinks(rom.id).length" :links="romLinks(rom.id)" />
            </div>
          </div>
        </template>
      </article>
      <div class="detail-grid">
        <div class="panel">
          <MediaCarousel :key="game.id" :media="carouselMedia" :owners="owners" />
        </div>
        <aside class="panel missing-panel">
          <h2>缺失媒体</h2>
          <template v-if="missingTypes.length">
            <p class="muted">以下 {{ missingTypes.length }} 类媒体尚未保存。</p>
            <div class="chips">
              <span v-for="type in missingTypes" :key="type" class="badge warning">
                {{ label(mediaLabels, type) }}
              </span>
            </div>
          </template>
          <p v-else class="success-text">所有类型的媒体均已保存。</p>

          <div v-if="problemMedia.length" class="problem-list">
            <h3>处理状态</h3>
            <div v-for="item in problemMedia" :key="item.id" class="problem">
              <span>
                {{ label(mediaLabels, item.mediaType) }} · {{ label(sourceLabels, item.source) }}
              </span>
              <span :class="['badge', item.status === 'failed' ? 'danger' : '']">
                {{ label(mediaStatusLabels, item.status) }}
              </span>
              <small v-if="item.error" class="muted">{{ item.error }}</small>
            </div>
          </div>

          <div class="upload-media">
            <h3>上传媒体</h3>
            <select v-model="uploadType" aria-label="上传媒体类型">
              <option v-for="type in MEDIA_TYPES" :key="type" :value="type">
                {{ label(mediaLabels, type) }}
              </option>
            </select>
            <input ref="mediaInput" type="file" hidden @change="uploadMedia" />
            <button type="button" @click="mediaInput?.click()">选择文件并上传</button>
          </div>
        </aside>
      </div>

    </template>

    <Modal v-if="dialog" :title="dialogTitle" @close="close">
      <form v-if="dialog === 'edit'" class="form" @submit.prevent="saveEdit">
        <label>游戏标题<input v-model="edit.title" required maxlength="500" /></label>
        <div class="form-grid">
          <label>开发商<input v-model="edit.developer" /></label>
          <label>发行商<input v-model="edit.publisher" /></label>
        </div>
        <label>发行年份<input v-model="edit.releaseYear" type="number" min="0" max="9999" /></label>
        <label>简介<textarea v-model="edit.description" rows="5" /></label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="close">取消</button>
          <button type="submit" class="primary" :disabled="saving">保存</button>
        </div>
      </form>

      <form v-else-if="dialog === 'release'" class="form" @submit.prevent="createRelease">
        <label>发行名称<input v-model="newRelease.title" required maxlength="500" /></label>
        <div class="form-grid">
          <label>
            地区
            <select v-model="newRelease.region">
              <option v-for="r in REGIONS" :key="r" :value="r">{{ regionLabels[r] }}</option>
            </select>
          </label>
          <label>
            版本类型
            <select v-model="newRelease.variantType">
              <option v-for="v in VARIANT_TYPES" :key="v" :value="v">{{ variantLabels[v] }}</option>
            </select>
          </label>
        </div>
        <label>
          底本发行
          <select v-model="newRelease.baseReleaseId">
            <option value="">无</option>
            <option v-for="r in releases" :key="r.id" :value="r.id">
              {{ r.title }}（{{ label(regionLabels, r.region) }}）
            </option>
          </select>
        </label>
        <label>语言<input v-model="newRelease.language" /></label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="close">取消</button>
          <button type="submit" class="primary" :disabled="saving">创建</button>
        </div>
      </form>

      <div v-else-if="dialog === 'attach'" class="form">
        <div class="row">
          <button type="button" :class="{ active: attachMode === 'existing' }" @click="attachMode = 'existing'">
            关联已有 ROM
          </button>
          <button type="button" :class="{ active: attachMode === 'upload' }" @click="attachMode = 'upload'">
            上传新 ROM
          </button>
        </div>
        <template v-if="attachMode === 'existing'">
          <form class="row" @submit.prevent="searchRoms">
            <input v-model="romQuery" class="grow" placeholder="搜索同平台的 ROM" aria-label="搜索 ROM" />
            <button type="submit">搜索</button>
          </form>
          <label>
            ROM
            <select v-model="selectedRom">
              <option value="">请选择 ROM</option>
              <option v-for="r in romOptions" :key="r.id" :value="r.id">
                {{ r.fileName }}（{{ formatSize(r.size) }}）
              </option>
            </select>
          </label>
        </template>
        <label v-else>
          ROM 文件
          <input
            type="file"
            @change="uploadFile = ($event.target as HTMLInputElement).files?.[0] ?? null"
          />
        </label>
        <label>碟号（可选）<input v-model="discNumber" type="number" min="1" /></label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="close">取消</button>
          <button type="button" class="primary" :disabled="saving" @click="attachRom">
            {{ saving ? "正在保存…" : "保存" }}
          </button>
        </div>
      </div>

      <form v-else-if="dialog === 'link'" class="form" @submit.prevent="createLink">
        <p class="muted">{{ linkTarget?.name }}</p>
        <label>
          网盘
          <select v-model="newLink.provider">
            <option value="ctfile">城通网盘</option>
            <option value="baidu">百度网盘</option>
            <option value="tianyi">天翼云盘</option>
            <option value="115">115 网盘</option>
          </select>
        </label>
        <label>链接地址<input v-model="newLink.url" type="url" required /></label>
        <label>提取码<input v-model="newLink.password" /></label>
        <label>备注<input v-model="newLink.note" /></label>
        <label class="check"><input v-model="newLink.isPrimary" type="checkbox" />设为主链接</label>
        <p v-if="formError" class="alert error">{{ formError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="saving" @click="close">取消</button>
          <button type="submit" class="primary" :disabled="saving">添加</button>
        </div>
      </form>
    </Modal>
  </section>
</template>

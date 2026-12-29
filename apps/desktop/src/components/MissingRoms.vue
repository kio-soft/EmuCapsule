<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { api, ApiError, enc, errorMessage, post, session } from "../api/client";
import type { MissingRom, RomScanResult } from "../api/types";
import { formatRomSize, label, notify, regionLabels, variantLabels } from "../labels";
import Modal from "./Modal.vue";

const scanning = ref(false);
const scanned = ref<number | null>(null);
const missing = ref<MissingRom[]>([]);
const selected = ref(new Set<string>());
const error = ref("");
const confirming = ref(false);
const deleting = ref(false);
const deleteError = ref("");

const selectedRoms = computed(() => missing.value.filter((rom) => selected.value.has(rom.id)));
const allSelected = computed(
  () => missing.value.length > 0 && selected.value.size === missing.value.length,
);

watch(
  () => session.token,
  () => {
    scanned.value = null;
    missing.value = [];
    selected.value = new Set();
    error.value = "";
    confirming.value = false;
    deleteError.value = "";
  },
);

function toggle(id: string, checked: boolean): void {
  const next = new Set(selected.value);
  if (checked) next.add(id);
  else next.delete(id);
  selected.value = next;
}

function toggleAll(checked: boolean): void {
  selected.value = checked ? new Set(missing.value.map((rom) => rom.id)) : new Set();
}

async function scan(): Promise<void> {
  if (!session.token || scanning.value) return;
  scanning.value = true;
  error.value = "";
  try {
    const result = await post<RomScanResult>("/roms/scan");
    scanned.value = result.scanned;
    missing.value = result.missing;
    selected.value = new Set();
    confirming.value = false;
  } catch (caught) {
    error.value = errorMessage(caught);
  } finally {
    scanning.value = false;
  }
}

function openDelete(): void {
  if (!selectedRoms.value.length || deleting.value) return;
  deleteError.value = "";
  confirming.value = true;
}

function closeDelete(): void {
  if (!deleting.value) confirming.value = false;
}

async function removeSelected(): Promise<void> {
  const targets = selectedRoms.value;
  if (!targets.length || deleting.value) return;
  deleting.value = true;
  deleteError.value = "";
  try {
    for (const rom of targets) {
      try {
        await api("DELETE", `/roms/${enc(rom.id)}`);
      } catch (caught) {
        if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
      }
    }
    confirming.value = false;
    notify(`已删除 ${targets.length} 个文件缺失的 ROM`);
    await scan();
  } catch (caught) {
    deleteError.value = errorMessage(caught);
  } finally {
    deleting.value = false;
  }
}

function otherNames(rom: MissingRom): string[] {
  return rom.fileNames.filter((name) => name !== rom.fileName);
}
</script>

<template>
  <div class="panel missing-roms">
    <div class="section-head">
      <h2>缺失文件检查</h2>
      <button type="button" class="primary" :disabled="!session.token || scanning || deleting" @click="scan">
        {{ scanning ? "正在检查…" : "检查缺失文件" }}
      </button>
    </div>
    <p class="muted small-text">
      检查仓库里的文件和扫描路径，找出已经找不到的 ROM。仓库文件已经不在，或扫描路径全部找不到时，会列入结果。只有网盘链接、从未写入路径索引的外部 ROM 不会列入。检查只列出结果，是否删除由你决定，也不会删除用户原文件。
    </p>
    <p v-if="!session.token" class="muted">登录后可检查缺失文件。</p>
    <p v-else-if="error" class="alert error">
      {{ error }}
      <button type="button" @click="scan">重试</button>
    </p>
    <p v-else-if="scanned === null" class="muted">尚未检查。</p>
    <p v-else-if="!missing.length" class="muted">
      已检查 {{ scanned }} 个 ROM，没有发现仓库文件或扫描路径缺失的记录。
    </p>
    <template v-else>
      <p class="muted">
        已检查 {{ scanned }} 个 ROM，发现 {{ missing.length }} 个文件缺失。勾选后可删除对应记录。
      </p>
      <div class="row between missing-roms-toolbar">
        <label class="check">
          <input
            type="checkbox"
            :checked="allSelected"
            :disabled="deleting"
            @change="toggleAll(($event.target as HTMLInputElement).checked)"
          />
          全选
        </label>
        <button
          type="button"
          class="danger-button"
          :disabled="!selectedRoms.length || deleting"
          @click="openDelete"
        >
          删除所选
        </button>
      </div>
      <div v-for="rom in missing" :key="rom.id" class="rom missing-rom">
        <label class="check missing-rom-head">
          <input
            type="checkbox"
            :checked="selected.has(rom.id)"
            :disabled="deleting"
            @change="toggle(rom.id, ($event.target as HTMLInputElement).checked)"
          />
          <strong class="break">{{ rom.fileName }}</strong>
          <span class="badge">{{ rom.platformName }}</span>
          <span class="badge warning">文件缺失</span>
        </label>
        <p v-if="otherNames(rom).length" class="muted small-text break">
          其他文件名：{{ otherNames(rom).join("、") }}
        </p>
        <p class="muted small-text">
          {{ formatRomSize(rom) }}
          <template v-if="rom.md5">
            · <span class="break">MD5 {{ rom.md5 }}</span>
          </template>
        </p>
        <p v-if="!rom.releases.length" class="muted small-text">未关联发行</p>
        <ul v-else class="delete-list">
          <li v-for="release in rom.releases" :key="release.id" class="break">
            <RouterLink :to="`/games/${enc(release.gameId)}`">{{ release.gameTitle }}</RouterLink>
            · {{ release.title }}（{{ label(regionLabels, release.region) }} ·
            {{ label(variantLabels, release.variantType) }}）
          </li>
        </ul>
      </div>
    </template>

    <Modal v-if="confirming" title="删除文件缺失的 ROM" @close="closeDelete">
      <form class="form" @submit.prevent="removeSelected">
        <p>
          确定删除所选的 {{ selectedRoms.length }} 个 ROM 吗？这些记录对应的仓库文件已经不在，或扫描路径已经全部找不到。删除后记录、媒体和网盘链接会一并去掉，用户原文件会保留，此操作无法撤销。
        </p>
        <ul class="delete-list">
          <li v-for="rom in selectedRoms" :key="rom.id" class="break">
            {{ rom.fileName }}
            <template v-if="rom.releases.length">
              · 将影响
              {{ rom.releases.map((release) => release.gameTitle).join("、") }}
            </template>
            <template v-else> · 未关联发行</template>
          </li>
        </ul>
        <p v-if="deleteError" class="alert error">{{ deleteError }}</p>
        <div class="form-actions">
          <button type="button" :disabled="deleting" @click="closeDelete">取消</button>
          <button type="submit" class="danger-button" :disabled="deleting">
            {{ deleting ? "正在删除…" : "确认删除" }}
          </button>
        </div>
      </form>
    </Modal>
  </div>
</template>

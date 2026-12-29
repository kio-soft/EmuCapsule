<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { PlatformDto } from "@emucapsule/shared";
import { api, ApiError, enc, errorMessage, getAll } from "../api/client";
import type { RomSummary } from "../api/types";
import { formatRomSize, notify } from "../labels";
import Modal from "./Modal.vue";
import RomFileNames from "./RomFileNames.vue";

defineProps<{ platforms: Map<string, PlatformDto> }>();
const emit = defineEmits<{ attach: [rom: RomSummary, mergeDuplicates: boolean] }>();

interface RomGroup {
  key: string;
  rom: RomSummary;
  roms: RomSummary[];
  fileNames: string[];
}

const roms = ref<RomSummary[]>([]);
const error = ref("");
const target = ref<RomGroup | null>(null);
const deleting = ref(false);
const deleteError = ref("");

const groups = computed<RomGroup[]>(() => {
  const result = new Map<string, RomGroup>();
  for (const rom of roms.value) {
    const key = rom.sha1 ? `${rom.platformId ?? ""}:${rom.sha1.toLowerCase()}` : `id:${rom.id}`;
    const group = result.get(key);
    if (!group) {
      result.set(key, {
        key,
        rom,
        roms: [rom],
        fileNames: [...new Set([rom.fileName, ...(rom.fileNames ?? [])])],
      });
      continue;
    }
    group.roms.push(rom);
    for (const name of [rom.fileName, ...(rom.fileNames ?? [])]) {
      if (!group.fileNames.includes(name)) group.fileNames.push(name);
    }
  }
  return [...result.values()];
});

async function load(): Promise<void> {
  error.value = "";
  try {
    roms.value = await getAll<RomSummary>("/roms", { unattached: true });
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

function confirm(group: RomGroup): void {
  target.value = group;
  deleteError.value = "";
}

function close(): void {
  if (!deleting.value) target.value = null;
}

async function remove(): Promise<void> {
  const group = target.value;
  if (!group || deleting.value) return;
  deleting.value = true;
  deleteError.value = "";
  try {
    for (const rom of group.roms) {
      try {
        await api("DELETE", `/roms/${enc(rom.id)}`);
      } catch (caught) {
        // 服务端可能已随前一条记录一并清理了重复记录。
        if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
      }
    }
    target.value = null;
    notify(`已删除 ROM：${group.rom.fileName}`);
  } catch (caught) {
    deleteError.value = errorMessage(caught);
  } finally {
    deleting.value = false;
    await load();
  }
}

onMounted(load);
defineExpose({ load });
</script>

<template>
  <div v-if="error" class="alert error">
    无法加载未关联的 ROM：{{ error }}
    <button type="button" @click="load">重试</button>
  </div>
  <section v-if="groups.length" class="panel unattached-roms">
    <div class="section-head">
      <div class="row">
        <h2>未关联的 ROM</h2>
        <span class="badge warning">{{ groups.length }} 个</span>
      </div>
    </div>
    <p class="muted">这些 ROM 还没有关联到任何发行。没有仓库内文件的外部 ROM 也会列在这里。</p>
    <div v-for="group in groups" :key="group.key" class="rom">
      <div class="rom-names-row">
        <span v-if="group.rom.platformId" class="badge">
          {{ platforms.get(group.rom.platformId)?.name }}
        </span>
        <span v-if="group.rom.hasFile === false" class="badge warning">无本地文件</span>
        <RomFileNames
          :rom-id="group.rom.id"
          :file-names="group.fileNames"
          :can-add="group.rom.hasFile !== false"
          @changed="load"
        />
      </div>
      <div class="rom-meta">
        <p class="muted small-text">
          {{ formatRomSize(group.rom) }}
          <template v-if="group.rom.md5">
            · <span class="break">MD5 {{ group.rom.md5 }}</span>
          </template>
        </p>
        <div class="row">
          <button
            type="button"
            class="small"
            @click="emit('attach', group.rom, group.roms.length > 1)"
          >
            关联到发行
          </button>
          <button
            type="button"
            class="small danger-button"
            :aria-label="`删除 ROM ${group.rom.fileName}`"
            @click="confirm(group)"
          >
            删除
          </button>
        </div>
      </div>
    </div>
  </section>

  <Modal v-if="target" title="删除 ROM" @close="close">
    <form class="form" @submit.prevent="remove">
      <p class="break">
        确定删除「{{ target.rom.fileName }}」吗？这个 ROM 及其媒体、网盘链接会从仓库中删除，此操作无法撤销。
      </p>
      <template v-if="target.roms.length > 1">
        <p class="muted small-text">内容相同的 {{ target.roms.length }} 条记录会一并删除：</p>
        <ul class="delete-list">
          <li v-for="rom in target.roms" :key="rom.id" class="break">{{ rom.fileName }}</li>
        </ul>
      </template>
      <p v-if="deleteError" class="alert error">{{ deleteError }}</p>
      <div class="form-actions">
        <button type="button" :disabled="deleting" @click="close">取消</button>
        <button type="submit" class="danger-button" :disabled="deleting">
          {{ deleting ? "正在删除…" : "确认删除" }}
        </button>
      </div>
    </form>
  </Modal>
</template>

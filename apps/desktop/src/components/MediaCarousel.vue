<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { enc, errorMessage, getBlob } from "../api/client";
import type { Media } from "../api/types";
import { available, mediaKind } from "../covers";
import { label, mediaLabels, notify, regionLabels, sourceLabels } from "../labels";
import AuthMedia from "./AuthMedia.vue";

const props = defineProps<{ media: Media[]; owners: Record<string, string> }>();

const filter = ref("");
const index = ref(0);

const usable = computed(() => props.media.filter(available));
const types = computed(() => [...new Set(usable.value.map((m) => m.mediaType))]);
const items = computed(() =>
  usable.value.filter((m) => !filter.value || m.mediaType === filter.value),
);
const current = computed(() => items.value[index.value]);

watch(items, () => {
  if (index.value >= items.value.length) index.value = 0;
});
watch(filter, () => {
  index.value = 0;
});

function move(delta: number): void {
  const count = items.value.length;
  if (count > 0) index.value = (index.value + delta + count) % count;
}

function owner(media: Media): string {
  const id = media.gameId ?? media.releaseId ?? media.romId ?? "";
  return props.owners[id] ?? "";
}

async function openFile(media: Media): Promise<void> {
  try {
    const blob = await getBlob(`/media/${enc(media.id)}/content`);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${label(mediaLabels, media.mediaType)}-${media.id}.${blob.type === "application/pdf" ? "pdf" : "bin"}`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    notify(errorMessage(error), "error");
  }
}
</script>

<template>
  <div class="carousel" tabindex="0" aria-label="媒体轮播" @keydown.left.prevent="move(-1)" @keydown.right.prevent="move(1)">
    <div class="section-head">
      <h2>媒体</h2>
      <select v-if="types.length" v-model="filter" aria-label="媒体类型">
        <option value="">全部媒体（{{ usable.length }}）</option>
        <option v-for="type in types" :key="type" :value="type">{{ label(mediaLabels, type) }}</option>
      </select>
    </div>

    <div v-if="current" class="carousel-stage">
      <AuthMedia
        v-if="mediaKind(current) !== 'file'"
        :key="current.id"
        :media-id="current.id"
        :kind="mediaKind(current) === 'video' ? 'video' : 'image'"
        :alt="label(mediaLabels, current.mediaType)"
        eager
      />
      <div v-else class="file-stage">
        <strong>{{ label(mediaLabels, current.mediaType) }}</strong>
        <button type="button" class="primary" @click="openFile(current)">下载文件</button>
      </div>
      <button
        v-if="items.length > 1"
        type="button"
        class="carousel-arrow prev"
        aria-label="上一个媒体"
        @click="move(-1)"
      >
        ‹
      </button>
      <button
        v-if="items.length > 1"
        type="button"
        class="carousel-arrow next"
        aria-label="下一个媒体"
        @click="move(1)"
      >
        ›
      </button>
    </div>
    <div v-else class="empty">暂无可显示的媒体</div>

    <template v-if="current">
      <div class="carousel-caption">
        <span>
          {{ label(mediaLabels, current.mediaType) }}
          <template v-if="current.region"> · {{ label(regionLabels, current.region) }}</template>
          · {{ label(sourceLabels, current.source) }}
          <template v-if="owner(current)"> · {{ owner(current) }}</template>
        </span>
        <span class="muted">{{ index + 1 }} / {{ items.length }}</span>
      </div>
      <div v-if="items.length > 1" class="thumbnails">
        <button
          v-for="(item, i) in items"
          :key="item.id"
          type="button"
          :class="{ active: i === index }"
          :aria-label="`查看第 ${i + 1} 个媒体：${label(mediaLabels, item.mediaType)}`"
          @click="index = i"
        >
          <AuthMedia
            v-if="mediaKind(item) === 'image'"
            :media-id="item.id"
            :alt="label(mediaLabels, item.mediaType)"
          />
          <span v-else class="thumb-label">{{ label(mediaLabels, item.mediaType) }}</span>
        </button>
      </div>
    </template>
  </div>
</template>

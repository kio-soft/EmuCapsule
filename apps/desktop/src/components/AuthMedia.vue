<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { enc, getBlob, settings, session } from "../api/client";

const props = withDefaults(
  defineProps<{
    mediaId?: string | null;
    alt: string;
    fallback?: string;
    kind?: "image" | "video";
    eager?: boolean;
  }>(),
  { mediaId: null, fallback: "", kind: "image", eager: false },
);

const root = ref<HTMLElement | null>(null);
const url = ref("");
const visible = ref(props.eager);
let controller: AbortController | undefined;
let observer: IntersectionObserver | undefined;

function clear(): void {
  controller?.abort();
  controller = undefined;
  if (url.value) URL.revokeObjectURL(url.value);
  url.value = "";
}

async function load(): Promise<void> {
  clear();
  if (!props.mediaId || !visible.value || !session.token) return;
  const current = new AbortController();
  controller = current;
  try {
    const blob = await getBlob(`/media/${enc(props.mediaId)}/content`, current.signal);
    if (!current.signal.aborted) url.value = URL.createObjectURL(blob);
  } catch {
    if (!current.signal.aborted) url.value = "";
  }
}

onMounted(() => {
  if (visible.value || typeof IntersectionObserver === "undefined") {
    visible.value = true;
    void load();
    return;
  }
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        visible.value = true;
        observer?.disconnect();
        void load();
      }
    },
    { rootMargin: "200px" },
  );
  if (root.value) observer.observe(root.value);
});

watch(
  () => [props.mediaId, settings.serverUrl, session.token],
  () => void load(),
);

onBeforeUnmount(() => {
  observer?.disconnect();
  clear();
});
</script>

<template>
  <div ref="root" class="auth-media">
    <video v-if="url && kind === 'video'" :src="url" controls preload="metadata" />
    <img v-else-if="url" :src="url" :alt="alt" @error="url = ''" />
    <div v-else class="media-placeholder">
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M14 17h20c5 0 8 4 9 10l1 7c.6 4-3 6-6 3l-5-5H15l-5 5c-3 3-6.6 1-6-3l1-7c1-6 4-10 9-10Z" />
        <path d="M15 21v8M11 25h8M31 23h.1M35 27h.1" />
      </svg>
      <span>{{ fallback || alt }}</span>
    </div>
  </div>
</template>

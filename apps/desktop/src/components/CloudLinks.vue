<script setup lang="ts">
import { computed } from "vue";
import type { CloudLink } from "../api/types";
import { copyText, label, providerLabels, safeUrl } from "../labels";

const props = defineProps<{ links: CloudLink[] }>();
const sorted = computed(() =>
  [...props.links].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary)),
);
</script>

<template>
  <ul v-if="sorted.length" class="cloud-links">
    <li v-for="link in sorted" :key="link.id">
      <div class="cloud-main">
        <div class="row">
          <strong>{{ label(providerLabels, link.provider) }}</strong>
          <span v-if="link.isPrimary" class="badge accent">主链接</span>
        </div>
        <a
          v-if="safeUrl(link.url)"
          :href="safeUrl(link.url)"
          target="_blank"
          rel="noopener noreferrer"
          class="break"
        >
          {{ link.url }}
        </a>
        <span v-else class="break">{{ link.url }}</span>
        <small v-if="link.note" class="muted">{{ link.note }}</small>
      </div>
      <div class="row">
        <span v-if="link.password" class="muted">提取码：<code>{{ link.password }}</code></span>
        <button
          v-if="link.password"
          type="button"
          class="small"
          @click="copyText(link.password, '提取码已复制')"
        >
          复制提取码
        </button>
        <button type="button" class="small" @click="copyText(link.url, '链接已复制')">复制链接</button>
      </div>
    </li>
  </ul>
</template>

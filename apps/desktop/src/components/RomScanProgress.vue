<script setup lang="ts">
import { computed } from "vue";
import type { RomScanJob } from "@emucapsule/shared";
import { formatSize } from "../labels";
import { scanCountsLabel, scanPercent, scanPhaseLabel } from "../scan-job";

const props = defineProps<{ job: RomScanJob; error?: string }>();

const percent = computed(() => scanPercent(props.job));
const bytes = computed(() => {
  const { currentBytes, currentTotalBytes } = props.job.progress;
  // 小文件瞬间读完，只为大文件显示字节进度。
  return currentTotalBytes >= 32 * 1024 * 1024
    ? `${formatSize(currentBytes)} / ${formatSize(currentTotalBytes)}`
    : "";
});
</script>

<template>
  <div class="scan-progress">
    <div class="row between nowrap">
      <strong>{{ scanPhaseLabel(job) }}</strong>
      <span v-if="percent !== null" class="scan-percent">{{ percent }}%</span>
    </div>
    <div
      :class="['progress', { indeterminate: percent === null }]"
      role="progressbar"
      aria-label="ROM 扫描进度"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="percent ?? undefined"
    >
      <span :style="percent === null ? undefined : { width: `${percent}%` }" />
    </div>
    <div class="row between muted small-text">
      <span v-if="job.phase === 'discovering'">已找到 {{ job.progress.total }} 个待处理文件</span>
      <span v-else>已处理 {{ job.progress.done }} / {{ job.progress.total }} 个文件</span>
      <span v-if="job.phase !== 'discovering'">{{ scanCountsLabel(job) }}</span>
    </div>
    <p v-if="job.progress.currentPath" class="scan-current muted small-text">
      <span :title="job.progress.currentPath">{{ job.progress.currentPath }}</span>
      <span v-if="bytes">{{ bytes }}</span>
    </p>
    <p v-if="error" class="error-text small-text">{{ error }}，正在重试…</p>
  </div>
</template>

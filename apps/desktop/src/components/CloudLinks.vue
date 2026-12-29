<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import { api, enc, errorMessage, post } from "../api/client";
import type { CloudLink } from "../api/types";
import { copyText, label, notify, providerLabels, safeUrl } from "../labels";
import Modal from "./Modal.vue";

export interface CloudTestDownloadResult {
  downloadedFileName: string;
  archive: boolean;
  files: Array<{ fileName: string; size: number; md5: string; sha1: string; crc32: string }>;
  matches: Array<{
    romId: string;
    fileName: string;
    md5: string;
    attached: boolean;
    alreadyHadLink: boolean;
  }>;
  updatedCurrentRom: boolean;
}

const props = defineProps<{
  links: CloudLink[];
  removeLink?: (link: CloudLink) => Promise<void>;
}>();
const emit = defineEmits<{ changed: [] }>();
const sorted = computed(() =>
  [...props.links].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary)),
);
const testing = ref(new Set<string>());
const results = reactive<Record<string, string>>({});
const pending = ref<CloudLink | null>(null);
const deleting = ref(false);
const deleteError = ref("");

function summarize(result: CloudTestDownloadResult): string {
  const names = result.files.map((file) => `${file.fileName}（MD5 ${file.md5}）`).join("、");
  const prefix = result.archive
    ? `已下载 ${result.downloadedFileName} 并解压：${names}`
    : `已下载 ${result.downloadedFileName}：${names}`;
  if (result.matches.length === 0) {
    return `${prefix}。游戏库中没有相同 MD5 的 ROM。`;
  }
  const attached = result.matches.filter((item) => item.attached);
  const existed = result.matches.filter((item) => item.alreadyHadLink);
  const parts = [prefix];
  if (attached.length) {
    parts.push(`已把网盘地址加到 ${attached.map((item) => item.fileName).join("、")}`);
  }
  if (existed.length) {
    parts.push(`${existed.map((item) => item.fileName).join("、")} 已有这条网盘地址`);
  }
  return `${parts.join("。")}。`;
}

async function testDownload(link: CloudLink): Promise<void> {
  if (testing.value.has(link.id)) return;
  testing.value = new Set(testing.value).add(link.id);
  results[link.id] = "";
  try {
    const result = await post<CloudTestDownloadResult>(
      `/cloud-links/${enc(link.id)}/test-download`,
    );
    results[link.id] = summarize(result);
    notify(result.matches.some((item) => item.attached) ? "已按 MD5 补上网盘地址" : "测试下载完成");
    emit("changed");
  } catch (caught) {
    results[link.id] = errorMessage(caught);
    notify(errorMessage(caught), "error");
  } finally {
    const next = new Set(testing.value);
    next.delete(link.id);
    testing.value = next;
  }
}

function askRemove(link: CloudLink): void {
  pending.value = link;
  deleteError.value = "";
}

function closeRemove(): void {
  if (!deleting.value) pending.value = null;
}

async function confirmRemove(): Promise<void> {
  const link = pending.value;
  if (!link || deleting.value) return;
  deleting.value = true;
  deleteError.value = "";
  try {
    if (props.removeLink) await props.removeLink(link);
    else await api("DELETE", `/cloud-links/${enc(link.id)}`);
    pending.value = null;
    notify("已删除网盘链接");
    emit("changed");
  } catch (caught) {
    deleteError.value = errorMessage(caught);
  } finally {
    deleting.value = false;
  }
}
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
        <small v-if="results[link.id]" class="muted break">{{ results[link.id] }}</small>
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
        <button
          type="button"
          class="small"
          :disabled="testing.has(link.id) || deleting"
          @click="testDownload(link)"
        >
          {{ testing.has(link.id) ? "正在测试下载…" : "测试下载" }}
        </button>
        <button
          type="button"
          class="small danger-button"
          :disabled="testing.has(link.id) || deleting"
          :aria-label="`删除网盘链接 ${label(providerLabels, link.provider)}`"
          @click="askRemove(link)"
        >
          删除
        </button>
      </div>
    </li>
  </ul>

  <Modal v-if="pending" title="删除网盘链接" @close="closeRemove">
    <form class="form" @submit.prevent="confirmRemove">
      <p>确定删除这条网盘链接吗？ROM 文件会保留。</p>
      <p class="break">
        <strong>{{ label(providerLabels, pending.provider) }}</strong>
      </p>
      <p class="break muted">{{ pending.url }}</p>
      <p v-if="deleteError" class="alert error">{{ deleteError }}</p>
      <div class="form-actions">
        <button type="button" :disabled="deleting" @click="closeRemove">取消</button>
        <button type="submit" class="danger-button" :disabled="deleting">
          {{ deleting ? "正在删除…" : "确认删除" }}
        </button>
      </div>
    </form>
  </Modal>
</template>

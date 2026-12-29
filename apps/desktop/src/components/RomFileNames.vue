<script setup lang="ts">
import { nextTick, ref } from "vue";
import { api, enc, errorMessage, post } from "../api/client";
import { notify } from "../labels";
import Modal from "./Modal.vue";

const props = withDefaults(
  defineProps<{
    romId: string;
    fileNames: string[];
    canAdd?: boolean;
    removeName?: (name: string) => Promise<void>;
    removeDescription?: (name: string) => string;
  }>(),
  { canAdd: true },
);
const emit = defineEmits<{ changed: [] }>();

const dialog = ref<"add" | "remove" | null>(null);
const target = ref("");
const newName = ref("");
const input = ref<HTMLInputElement | null>(null);
const saving = ref(false);
const error = ref("");

function confirm(name: string): void {
  target.value = name;
  error.value = "";
  dialog.value = "remove";
}

async function openAdd(): Promise<void> {
  newName.value = "";
  error.value = "";
  dialog.value = "add";
  await nextTick();
  input.value?.focus();
}

function close(): void {
  if (!saving.value) dialog.value = null;
}

async function run(action: () => Promise<unknown>, message: string): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  error.value = "";
  try {
    await action();
    dialog.value = null;
    notify(message);
    emit("changed");
  } catch (caught) {
    error.value = errorMessage(caught);
  } finally {
    saving.value = false;
  }
}

function remove(): Promise<void> {
  const name = target.value;
  return run(
    () =>
      props.removeName
        ? props.removeName(name)
        : api("DELETE", `/roms/${enc(props.romId)}/file-names`, { params: { fileName: name } }),
    `已删除文件名：${name}`,
  );
}

async function add(): Promise<void> {
  const name = newName.value.trim();
  if (!name) {
    error.value = "请输入文件名";
    return;
  }
  if (/[\\/]/.test(name)) {
    error.value = "文件名不能包含路径分隔符";
    return;
  }
  await run(() => post(`/roms/${enc(props.romId)}/file-names`, { fileName: name }), `已添加文件名：${name}`);
}
</script>

<template>
  <div class="rom-file-names">
    <div v-for="name in fileNames" :key="name" class="rom-file-name">
      <strong class="break">{{ name }}</strong>
      <button
        v-if="fileNames.length > 1"
        type="button"
        class="file-name-remove"
        :aria-label="`删除文件名 ${name}`"
        title="删除文件名"
        @click="confirm(name)"
      >
        ×
      </button>
    </div>
    <button
      v-if="canAdd"
      type="button"
      class="file-name-add"
      aria-label="添加文件名"
      title="添加文件名"
      @click="openAdd"
    >
      +
    </button>
  </div>

  <Modal v-if="dialog === 'remove'" title="删除文件名" @close="close">
    <form class="form" @submit.prevent="remove">
      <p class="break">
        {{
          removeDescription
            ? removeDescription(target)
            : `确定删除文件名「${target}」吗？ROM 文件本身会保留。`
        }}
      </p>
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="form-actions">
        <button type="button" :disabled="saving" @click="close">取消</button>
        <button type="submit" class="danger-button" :disabled="saving">
          {{ saving ? "正在删除…" : "确认删除" }}
        </button>
      </div>
    </form>
  </Modal>

  <Modal v-else-if="dialog === 'add'" title="添加文件名" @close="close">
    <form class="form" @submit.prevent="add">
      <label>
        文件名
        <input ref="input" v-model="newName" required maxlength="500" :disabled="saving" />
      </label>
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="form-actions">
        <button type="button" :disabled="saving" @click="close">取消</button>
        <button type="submit" class="primary" :disabled="saving">
          {{ saving ? "正在添加…" : "添加" }}
        </button>
      </div>
    </form>
  </Modal>
</template>

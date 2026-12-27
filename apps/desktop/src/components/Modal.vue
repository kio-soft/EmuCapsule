<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";

defineProps<{ title: string }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);

onMounted(() => dialog.value?.showModal());
onBeforeUnmount(() => dialog.value?.close());
</script>

<template>
  <dialog
    ref="dialog"
    class="modal"
    @cancel.prevent="emit('close')"
    @click.self="emit('close')"
  >
    <div class="modal-body">
      <div class="section-head">
        <h2>{{ title }}</h2>
        <button type="button" class="icon-button" aria-label="关闭" @click="emit('close')">×</button>
      </div>
      <slot />
    </div>
  </dialog>
</template>

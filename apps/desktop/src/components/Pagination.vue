<script setup lang="ts">
import { computed } from "vue";

const props = withDefaults(
  defineProps<{
    page: number;
    pageSize: number;
    total: number;
    sizes?: number[];
    disabled?: boolean;
  }>(),
  { sizes: () => [], disabled: false },
);

const emit = defineEmits<{
  change: [page: number];
  size: [size: number];
}>();

const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)));

function jump(event: Event): void {
  const input = event.target as HTMLInputElement;
  const value = Number(input.value);
  if (Number.isInteger(value) && value >= 1 && value <= pages.value) {
    emit("change", value);
  } else {
    input.value = String(props.page);
  }
}
</script>

<template>
  <div class="pagination">
    <span class="muted">共 {{ total }} 条，第 {{ page }} / {{ pages }} 页</span>
    <div class="row">
      <select
        v-if="sizes.length"
        :value="pageSize"
        aria-label="每页数量"
        :disabled="disabled"
        @change="emit('size', Number(($event.target as HTMLSelectElement).value))"
      >
        <option v-for="size in sizes" :key="size" :value="size">每页 {{ size }} 条</option>
      </select>
      <button type="button" :disabled="disabled || page <= 1" @click="emit('change', page - 1)">
        上一页
      </button>
      <input
        v-if="pages > 1"
        class="page-input"
        type="number"
        min="1"
        :max="pages"
        :value="page"
        aria-label="跳转到页码"
        :disabled="disabled"
        @change="jump"
      />
      <button
        type="button"
        :disabled="disabled || page >= pages"
        @click="emit('change', page + 1)"
      >
        下一页
      </button>
    </div>
  </div>
</template>

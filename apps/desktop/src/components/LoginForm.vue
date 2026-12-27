<script setup lang="ts">
import { ref } from "vue";
import { errorMessage, login } from "../api/client";

const emit = defineEmits<{ success: [] }>();
const username = ref("");
const password = ref("");
const error = ref("");
const loading = ref(false);

async function submit(): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    await login(username.value.trim(), password.value);
    password.value = "";
    emit("success");
  } catch (caught) {
    error.value = errorMessage(caught);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <form class="form" @submit.prevent="submit">
    <label>用户名<input v-model="username" autocomplete="username" required /></label>
    <label>
      密码
      <input v-model="password" type="password" autocomplete="current-password" required />
    </label>
    <p v-if="error" class="alert error">{{ error }}</p>
    <button type="submit" class="primary" :disabled="loading">
      {{ loading ? "正在登录…" : "登录" }}
    </button>
  </form>
</template>

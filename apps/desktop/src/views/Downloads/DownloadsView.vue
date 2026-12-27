<template>
  <section>
    <div class="page-head">
      <div>
        <p class="eyebrow">本机文件</p>
        <h1>下载</h1>
      </div>
    </div>
    <div class="empty">
      <h2>下载队列尚未启用</h2>
      <p>可以在游戏详情页直接下载 ROM。</p>
      <RouterLink class="button" to="/">前往游戏仓库</RouterLink>
    </div>
  </section>
</template>

<script setup lang="ts">
import { RouterLink } from "vue-router";
</script>

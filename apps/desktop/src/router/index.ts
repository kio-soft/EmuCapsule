import { createRouter, createWebHistory } from "vue-router";
import { session } from "../api/client";
import LibraryView from "../views/Library/LibraryView.vue";
import GameDetailView from "../views/GameDetail/GameDetailView.vue";
import ScrapeView from "../views/Scrape/ScrapeView.vue";
import DownloadsView from "../views/Downloads/DownloadsView.vue";
import SettingsView from "../views/Settings/SettingsView.vue";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", name: "library", component: LibraryView },
    { path: "/games/:id", name: "game-detail", component: GameDetailView },
    { path: "/scrape", name: "scrape", component: ScrapeView },
    { path: "/downloads", name: "downloads", component: DownloadsView },
    { path: "/settings", name: "settings", component: SettingsView },
    { path: "/login", name: "login", component: { render: () => null } },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
  scrollBehavior(to, from, saved) {
    if (saved) return saved;
    if (to.path === from.path) return false;
    return { top: 0 };
  },
});

router.beforeEach((to) => {
  if (to.name === "login") {
    return session.token ? "/" : true;
  }
  if (!session.token && to.name !== "settings") {
    return { path: "/login", query: { redirect: to.fullPath } };
  }
  return true;
});

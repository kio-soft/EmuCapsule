import { defineStore } from "pinia";
import type { HealthReport } from "@emucapsule/shared";
import { fetchHealth } from "../api/health";
import { healthLabel } from "../health-label";

export const useHealthStore = defineStore("health", {
  state: () => ({
    report: null as HealthReport | null,
    error: null as string | null,
    loading: false,
  }),
  getters: {
    label(state): string {
      return healthLabel(state.report, state.error);
    },
  },
  actions: {
    async refresh(): Promise<void> {
      this.loading = true;
      this.error = null;
      try {
        this.report = await fetchHealth();
      } catch (caught: unknown) {
        this.report = null;
        this.error = caught instanceof Error ? caught.message : "无法连接服务端";
      } finally {
        this.loading = false;
      }
    },
  },
});

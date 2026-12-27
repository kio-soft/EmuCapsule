import type { HealthReport } from "@emucapsule/shared";
import { settings } from "./client";

export function apiBase(): string {
  return settings.serverUrl;
}

export async function fetchHealth(base = apiBase()): Promise<HealthReport> {
  const response = await fetch(`${base}/api/health`, {
    signal: AbortSignal.timeout(8000),
  });
  const body = (await response.json()) as HealthReport;
  if (!response.ok && body.status !== "error") {
    throw new Error(`健康检查返回 ${response.status}`);
  }
  return body;
}

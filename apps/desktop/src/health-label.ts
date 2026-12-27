import type { HealthReport } from "@emucapsule/shared";

export function healthLabel(
  report: HealthReport | null,
  error: string | null,
): string {
  if (error) {
    return `服务端不可用：${error}`;
  }
  if (!report) {
    return "正在检查服务端…";
  }
  if (report.status === "ok") {
    return "服务端正常";
  }
  return report.message ? `服务端异常：${report.message}` : "服务端异常";
}

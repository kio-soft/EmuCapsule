import { ApiError } from "../../common/errors";
import { fetchPublic, readJson } from "./cloud-http";

const API_BASE = "https://api.ctfile.com/url";

export interface ResolvedDownload {
  url: string;
  fileName: string;
}

interface CtfileShare {
  id: string;
  passcode: string;
}

export function parseCtfileShare(value: string, password?: string | null): CtfileShare | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!/(^|\.)ctfile\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || !["f", "file"].includes(parts[0]!.toLowerCase())) return null;
  const id = parts.slice(1).join("/");
  if (!id) return null;
  return {
    id,
    passcode: (password ?? url.searchParams.get("p") ?? "").trim(),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asNumber(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

async function waitUntil(startTime: number, waitSeconds: number): Promise<void> {
  const readyAt = (startTime + waitSeconds) * 1000;
  const delay = readyAt - Date.now();
  if (delay <= 0) return;
  if (delay > 60_000) {
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "城通网盘要求等待较长时间后才能下载，请稍后重试");
  }
  await new Promise((resolve) => setTimeout(resolve, delay));
}

export async function resolveCtfileDownload(
  shareUrl: string,
  password?: string | null,
): Promise<ResolvedDownload> {
  const share = parseCtfileShare(shareUrl, password);
  if (!share) {
    throw new ApiError(422, "CLOUD_DOWNLOAD_UNSUPPORTED", "无法识别这个城通网盘分享地址");
  }
  const query = new URLSearchParams({
    kind: "file",
    id: share.id,
    folder_id: "0",
    fk: "",
    passcode: share.passcode,
    type_id: "0",
  });
  const resourceResponse = await fetchPublic(`${API_BASE}/resource?${query.toString()}`, {
    headers: {
      Origin: "https://url01.ctfile.com",
      Referer: "https://url01.ctfile.com/",
    },
  });
  const resource = await readJson(resourceResponse);
  if (asNumber(resource.code) !== 200) {
    throw new ApiError(
      502,
      "CLOUD_DOWNLOAD_FAILED",
      asString(resource.msg || resource.message) || "无法读取城通网盘分享信息",
    );
  }
  const data = asRecord(resource.data);
  const capabilities = asRecord(data.capabilities);
  if (asString(capabilities.kind) === "dir") {
    throw new ApiError(422, "CLOUD_DOWNLOAD_UNSUPPORTED", "暂不支持文件夹分享的测试下载");
  }
  if (capabilities.passcodeRequired === true && !share.passcode) {
    throw new ApiError(422, "CLOUD_PASSWORD_REQUIRED", "这个链接需要提取码");
  }
  if (capabilities.download === false || capabilities.canDownload === false) {
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "这个城通网盘分享当前不能下载");
  }
  const file = asRecord(data.file);
  const fileName = asString(file.file_name) || "download.bin";
  await waitUntil(asNumber(file.start_time), asNumber(file.wait_seconds));

  const downloadResponse = await fetchPublic(`${API_BASE}/download`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://url01.ctfile.com",
      Referer: "https://url01.ctfile.com/",
    },
    body: JSON.stringify({
      context: {
        kind: "file",
        id: share.id,
        folder_id: "0",
        fk: "",
        passcode: share.passcode,
        type_id: "0",
      },
      app: false,
      verifycode: asString(file.verifycode),
      original_file: {
        file_id: file.file_id,
        userid: file.userid,
        file_chk: file.file_chk,
        start_time: file.start_time,
        wait_seconds: file.wait_seconds,
      },
      carrier: 0,
    }),
  });
  const download = await readJson(downloadResponse);
  const payload = asRecord(download.data);
  const code = asNumber(download.code || payload.code);
  if (code === 218) {
    throw new ApiError(502, "CLOUD_DOWNLOAD_FAILED", "城通网盘仍在准备下载，请稍后重试");
  }
  if (code === 219) {
    throw new ApiError(502, "CLOUD_LOGIN_REQUIRED", "这个城通网盘分享需要登录后才能下载");
  }
  const downurl = asString(payload.downurl || download.downurl);
  if (code !== 200 || !downurl) {
    throw new ApiError(
      502,
      "CLOUD_DOWNLOAD_FAILED",
      asString(download.msg || download.message || payload.message) || "无法取得城通网盘下载地址",
    );
  }
  return { url: downurl, fileName: asString(payload.file_name) || fileName };
}

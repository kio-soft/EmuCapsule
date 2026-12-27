import type { DirectDownloadDto } from "@emucapsule/shared";
import { enc, get, settings } from "./api/client";

/** 通过临时直链直接下载单个 ROM。本机下载队列在 M5 实现。 */
export async function downloadRom(romId: string): Promise<void> {
  const direct = await get<DirectDownloadDto>(`/roms/${enc(romId)}/download-url`);
  const signed = new URL(direct.url);
  // 使用用户配置的服务端地址，兼容反向代理。
  const url = `${settings.serverUrl}${signed.pathname}${signed.search}`;
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = direct.fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

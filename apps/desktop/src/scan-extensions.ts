import {
  defaultRomExtensions,
  isArchiveExtension,
  MAX_ROM_EXTENSIONS,
  normalizeRomExtension,
} from "@emucapsule/shared";

const STORAGE_KEY = "emucapsule.scanExtensions";

export type ParsedExtensions =
  | { extensions: string[]; error?: undefined }
  | { extensions?: undefined; error: string };

export function parseScanExtensions(input: string): ParsedExtensions {
  const extensions = new Set<string>();
  for (const part of input.split(/[\s,，、;；|]+/)) {
    if (!part) continue;
    const extension = normalizeRomExtension(part);
    if (!extension) return { error: `扩展名「${part}」无效，请按 .nes 这样的格式填写` };
    if (isArchiveExtension(extension)) {
      return {
        error:
          extension.endsWith(".zip")
            ? "不用填写 .zip，扫描时会自动打开 zip。请填写压缩包内 ROM 的扩展名，例如 .nes"
            : "目前只支持 zip 压缩包，不能扫描 rar 或 7z",
      };
    }
    extensions.add(extension);
  }
  if (extensions.size === 0) return { error: "请至少填写一个扩展名" };
  if (extensions.size > MAX_ROM_EXTENSIONS) {
    return { error: `扩展名不能超过 ${MAX_ROM_EXTENSIONS} 个` };
  }
  return { extensions: [...extensions] };
}

function readSaved(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 该平台上次扫描使用的扩展名；没有记录时用平台的常见扩展名。 */
export function loadScanExtensions(platformId: string, platformCode: string | undefined): string {
  const saved = readSaved()[platformId];
  if (Array.isArray(saved) && saved.every((item) => typeof item === "string")) {
    const parsed = parseScanExtensions(saved.join(","));
    if (parsed.extensions) return parsed.extensions.join(", ");
  }
  return defaultRomExtensions(platformCode).join(", ");
}

export function saveScanExtensions(platformId: string, extensions: string[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readSaved(), [platformId]: extensions }));
  } catch {
    // 记不住扩展名不影响扫描。
  }
}

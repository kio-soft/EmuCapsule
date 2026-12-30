/** 一次扫描最多可以指定的扩展名数量。 */
export const MAX_ROM_EXTENSIONS = 50;

const ARCHIVE_EXTENSIONS = [".zip", ".rar", ".7z"];

const DEFAULT_ROM_EXTENSIONS: Record<string, readonly string[]> = {
  fc: [".nes", ".fds", ".unf", ".unif"],
  nes: [".nes", ".fds", ".unf", ".unif"],
  snes: [".sfc", ".smc"],
  sfc: [".sfc", ".smc"],
  md: [".md", ".gen", ".smd", ".bin"],
  gb: [".gb", ".gbc"],
  gbc: [".gbc", ".gb"],
  gba: [".gba"],
  n64: [".z64", ".n64", ".v64"],
  nds: [".nds"],
  ps1: [".chd", ".cue", ".bin", ".iso", ".pbp"],
  ps2: [".chd", ".iso"],
  saturn: [".chd", ".cue", ".bin", ".iso"],
  dreamcast: [".chd", ".gdi", ".cdi", ".bin"],
};

/** 把 `nes`、`.NES`、`*.nes` 统一成 `.nes`；格式无效时返回 null。 */
export function normalizeRomExtension(value: string): string | null {
  const body = value.trim().toLowerCase().replace(/^\*?\./, "");
  if (body.length > 30 || !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(body)) return null;
  return `.${body}`;
}

/** 压缩包由扫描程序自行处理，不能作为 ROM 扩展名。 */
export function isArchiveExtension(extension: string): boolean {
  return ARCHIVE_EXTENSIONS.some((archive) => extension.endsWith(archive));
}

/** 文件名是否以指定扩展名之一结尾，忽略大小写。 */
export function matchesRomExtension(fileName: string, extensions: readonly string[]): boolean {
  const name = fileName.trim().toLowerCase();
  return extensions.some((extension) => name.length > extension.length && name.endsWith(extension));
}

/** 平台常用的 ROM 扩展名；未知平台返回空列表。 */
export function defaultRomExtensions(platformCode: string | undefined): string[] {
  const code = platformCode?.toLowerCase() ?? "";
  return Object.prototype.hasOwnProperty.call(DEFAULT_ROM_EXTENSIONS, code)
    ? [...DEFAULT_ROM_EXTENSIONS[code]!]
    : [];
}

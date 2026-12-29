import { reactive } from "vue";

export const regionLabels: Record<string, string> = {
  world: "全球",
  jp: "日本",
  us: "美国",
  eu: "欧洲",
  cn: "中国",
  kr: "韩国",
  asia: "亚洲",
  other: "其他",
};

export const variantLabels: Record<string, string> = {
  original: "原版",
  revision: "修订",
  demo: "试玩",
  prototype: "原型",
  translation: "翻译",
  hack: "改版",
  sample: "样品",
  compilation: "合集",
  other: "其他",
};

export const mediaLabels: Record<string, string> = {
  cover: "封面",
  box_back: "包装背面",
  screenshot: "游戏截图",
  title_screen: "标题画面",
  logo: "标志",
  fanart: "宣传图",
  disc: "光盘",
  cartridge: "卡带",
  manual: "说明书",
  video: "视频",
  bezel: "边框",
  marquee: "招牌",
};

export const mediaStatusLabels: Record<string, string> = {
  pending: "等待下载",
  stored: "已保存",
  missing: "缺失",
  failed: "下载失败",
};

export const sourceLabels: Record<string, string> = {
  screenscraper: "ScreenScraper",
  launchbox: "LaunchBox",
  regvault: "REG-Vault",
  hfsplay: "HFS-DB",
  igdb: "IGDB",
  upload: "手工上传",
};

export const providerLabels: Record<string, string> = {
  ctfile: "城通网盘",
  baidu: "百度网盘",
  tianyi: "天翼云盘",
  "115": "115 网盘",
};

export const jobStatusLabels: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  retrying: "重试中",
  paused: "已暂停",
  "awaiting-confirmation": "待确认",
  completed: "已完成",
  "completed-with-errors": "完成但有错误",
  failed: "失败",
  "source-unavailable": "来源不可用",
};

export const itemStatusLabels: Record<string, string> = {
  pending: "等待处理",
  completed: "已完成",
  "awaiting-confirmation": "待确认",
  "not-found": "未找到",
  failed: "失败",
  skipped: "已跳过",
};

export const scopeLabels: Record<string, string> = {
  game: "单个游戏",
  release: "发行",
  rom: "ROM 文件",
  platform: "平台",
  library: "整个仓库",
};

export const logLabels: Record<string, string> = {
  info: "信息",
  warn: "警告",
  error: "错误",
};

export const fieldLabels: Record<string, string> = {
  title: "标题",
  sortTitle: "排序标题",
  description: "简介",
  developer: "开发商",
  publisher: "发行商",
  releaseYear: "发行年份",
  platformId: "平台",
};

export function label(map: Record<string, string>, value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "未设置";
  return map[value] ?? value;
}

export function formatSize(size: number | null | undefined): string {
  if (size === null || size === undefined) return "未知大小";
  if (size < 1024) return `${size} 字节`;

  const units = ["KB", "MB", "GB", "TB"];
  let value = size / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`;
}

export function formatRomSize(rom: { size: number; hasFile?: boolean }): string {
  if (rom.hasFile === false && rom.size === 0) return "未知大小";
  return formatSize(rom.size);
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

export function safeUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export const toasts = reactive<Array<{ id: number; text: string; kind: "success" | "error" }>>([]);
let nextToast = 1;

export function notify(text: string, kind: "success" | "error" = "success"): void {
  const id = nextToast++;
  toasts.push({ id, text, kind });
  setTimeout(() => {
    const index = toasts.findIndex((t) => t.id === id);
    if (index >= 0) toasts.splice(index, 1);
  }, 3200);
}

export async function copyText(value: string, success = "已复制"): Promise<void> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(value);
        notify(success);
        return;
      } catch {
        // 剪贴板接口不可用时改用兼容方式。
      }
    }
    const previous = document.activeElement as HTMLElement | null;
    const area = document.createElement("textarea");
    area.value = value;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    let ok = false;
    try {
      area.select();
      ok = document.execCommand("copy");
    } finally {
      area.remove();
      previous?.focus({ preventScroll: true });
    }
    if (!ok) throw new Error("copy failed");
    notify(success);
  } catch {
    notify("复制失败，请手动复制", "error");
  }
}

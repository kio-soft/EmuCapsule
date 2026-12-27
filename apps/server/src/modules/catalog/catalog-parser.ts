import type { Region, VariantType } from "@emucapsule/shared";

export interface CatalogEntry {
  nameEn: string;
  nameCn: string;
  base: string;
  region: Region;
  variantType: VariantType;
  language: string | null;
  revision: string | null;
  occurrence: number;
}

export interface CatalogGame {
  base: string;
  title: string;
  entries: CatalogEntry[];
}

interface CsvRow {
  line: number;
  fields: string[];
}

function decode(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: true }).decode(buffer);
    } catch {
      throw new Error("文件编码无法识别，请保存为 UTF-8");
    }
  }
}

function parseCsv(input: string): CsvRow[] {
  const text = input.replace(/^\uFEFF/, "");
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  let line = 1;
  let start = 1;

  const finishRow = (): void => {
    fields.push(field);
    if (fields.some((value) => value.trim() !== "")) {
      rows.push({ line: start, fields });
    }
    fields = [];
    field = "";
    closed = false;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        if (c === "\n") line++;
        field += c;
      }
      continue;
    }
    if (c === ",") {
      fields.push(field);
      field = "";
      closed = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      finishRow();
      line++;
      start = line;
    } else if (c === '"' && field === "" && !closed) {
      quoted = true;
    } else {
      if (closed || c === '"') {
        throw new Error(`第 ${line} 行的引号格式不正确`);
      }
      field += c;
    }
  }
  if (quoted) throw new Error(`第 ${start} 行的引号没有闭合`);
  if (field !== "" || fields.length > 0 || closed) finishRow();
  return rows;
}

const REGION_NAMES: Record<string, Region> = {
  world: "world",
  japan: "jp",
  usa: "us",
  canada: "us",
  europe: "eu",
  france: "eu",
  germany: "eu",
  spain: "eu",
  italy: "eu",
  sweden: "eu",
  "united kingdom": "eu",
  china: "cn",
  korea: "kr",
  asia: "asia",
  taiwan: "asia",
  "hong kong": "asia",
  australia: "other",
  russia: "other",
  brazil: "other",
  india: "other",
  unknown: "other",
};

function regionOf(tag: string): Region | undefined {
  const parts = tag.split(",").map((part) => part.trim().toLowerCase());
  if (parts.length === 0) return undefined;
  const regions = parts.map((part) =>
    Object.prototype.hasOwnProperty.call(REGION_NAMES, part)
      ? REGION_NAMES[part]
      : undefined,
  );
  if (regions.some((region) => region === undefined)) return undefined;
  return regions[0];
}

function splitName(name: string): { base: string; tags: string[] } {
  let base = name.trim();
  const tags: string[] = [];
  while (true) {
    const match = base.match(/^(.*\S)\s*(?:\(([^()]*)\)|\[([^\[\]]*)\])$/);
    if (!match) break;
    tags.unshift((match[2] ?? match[3] ?? "").trim());
    base = match[1]!.trim();
  }
  return { base, tags };
}

function entry(nameEn: string, nameCn: string): CatalogEntry {
  const { base, tags } = splitName(nameEn);
  let region: Region = "other";
  let language: string | null = null;
  let revision: string | null = null;
  let variantType: VariantType = "original";

  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i]!;
    const found = regionOf(tag);
    if (found && i === 0) {
      region = found;
      continue;
    }
    if (/^(?:[A-Z][a-z](?:-[A-Za-z]+)?)(?:,[A-Z][a-z](?:-[A-Za-z]+)?)*$/.test(tag)) {
      const known = /^(En|Ja|Zh|Fr|De|Es|It|Nl|Pt|Sv|Ko|Ru|Ar|Pl|Da|Fi|No|Pt-BR|Zh-Hans|Zh-Hant)$/;
      if (tag.split(",").every((part) => known.test(part))) {
        language = tag.toLowerCase();
        continue;
      }
    }
    if (/^(?:rev\b.*|v\d+(?:\.\d+)*)$/i.test(tag)) {
      revision = tag;
    }
  }

  const lower = tags.map((tag) => tag.toLowerCase());
  if (lower.some((tag) => /^(chs|cht|zh-hans|zh-hant)$/.test(tag) || /^t[-+]/.test(tag))) {
    variantType = "translation";
  } else if (lower.some((tag) => /^(hack|h)$/.test(tag))) {
    variantType = "hack";
  } else if (lower.some((tag) => /^(beta|demo)(\s+\d+)?$/.test(tag))) {
    variantType = "demo";
  } else if (lower.some((tag) => /^(possible\s+)?proto(type)?(\s+\d+)?$/.test(tag))) {
    variantType = "prototype";
  } else if (lower.includes("sample")) {
    variantType = "sample";
  } else if (revision) {
    variantType = "revision";
  } else if (lower.some((tag) => ["pirate", "unl", "alt"].includes(tag))) {
    variantType = "other";
  }

  return { nameEn, nameCn, base, region, variantType, language, revision, occurrence: 0 };
}

export function parseCatalog(buffer: Buffer): CatalogGame[] {
  const rows = parseCsv(decode(buffer));
  const header = rows[0];
  if (!header) throw new Error("文件为空，至少需要表头 Name EN,Name CN");
  const columns = header.fields.map((value) => value.trim().toLowerCase());
  const enIndex = columns.indexOf("name en");
  const cnIndex = columns.indexOf("name cn");
  if (enIndex < 0 || cnIndex < 0 || enIndex === cnIndex) {
    throw new Error("表头必须包含 Name EN 和 Name CN");
  }

  const games: CatalogGame[] = [];
  const seen = new Map<string, number>();
  for (const row of rows.slice(1)) {
    if (row.fields.length !== header.fields.length) {
      throw new Error(`第 ${row.line} 行的列数与表头不一致`);
    }
    const nameEn = row.fields[enIndex]!.trim();
    const nameCn = row.fields[cnIndex]!.trim();
    if (!nameEn) throw new Error(`第 ${row.line} 行缺少 Name EN`);
    if (nameEn.length > 500 || nameCn.length > 500) {
      throw new Error(`第 ${row.line} 行的名称超过 500 个字符`);
    }
    if (nameEn.includes("\u0000") || nameCn.includes("\u0000")) {
      throw new Error(`第 ${row.line} 行包含无效字符`);
    }
    const occurrence = seen.get(nameEn) ?? 0;
    seen.set(nameEn, occurrence + 1);
    const item = entry(nameEn, nameCn);
    item.occurrence = occurrence;
    games.push({ base: item.base, title: nameCn || item.base, entries: [item] });
  }
  return games;
}

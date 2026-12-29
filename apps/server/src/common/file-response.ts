import type { Request, Response } from "express";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import type { ByteRange, OpenedRomFile, StorageService } from "../modules/storage/storage.service";
import { ApiError } from "./errors";

export type RangeResult =
  | { kind: "full" }
  | { kind: "partial"; range: ByteRange }
  | { kind: "unsatisfiable" };

export function parseRange(header: string | undefined, size: number): RangeResult {
  if (header === undefined) return { kind: "full" };
  const match = /^bytes=(.*)$/i.exec(header.trim());
  // RFC 9110：未知单位忽略 Range。
  if (!match) return { kind: "full" };
  const spec = match[1]!.trim();
  // 多段范围由服务端忽略，返回完整文件。
  if (spec.includes(",")) return { kind: "full" };

  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts || (parts[1] === "" && parts[2] === "")) {
    return { kind: "unsatisfiable" };
  }
  const first = parts[1]!;
  const last = parts[2]!;
  if (size === 0) return { kind: "unsatisfiable" };

  if (first === "") {
    const suffix = Number(last);
    if (suffix <= 0) return { kind: "unsatisfiable" };
    return {
      kind: "partial",
      range: { start: Math.max(0, size - suffix), end: size - 1 },
    };
  }

  const start = Number(first);
  if (last !== "" && Number(last) < start) {
    return { kind: "unsatisfiable" };
  }
  if (start >= size) return { kind: "unsatisfiable" };
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return { kind: "partial", range: { start, end } };
}

export function contentDisposition(
  fileName: string,
  disposition: "attachment" | "inline",
): string {
  const fallback =
    fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export interface SendFileOptions {
  storageKey?: string | null;
  opened?: OpenedRomFile;
  fileName: string;
  contentType: string;
  disposition: "attachment" | "inline";
  etag?: string;
  headers?: Record<string, string>;
}

export async function sendFile(
  storage: StorageService,
  req: Request,
  res: Response,
  options: SendFileOptions,
): Promise<void> {
  const opened = options.opened ?? (await openWarehouseFile(storage, options.storageKey ?? null));
  try {
    await sendOpenedFile(req, res, options, opened);
  } finally {
    await opened.dispose();
  }
}

async function openWarehouseFile(
  storage: StorageService,
  storageKey: string | null,
): Promise<OpenedRomFile> {
  if (!storageKey) {
    throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
  }
  const size = await storage.size(storageKey);
  return {
    size,
    read: (range) => storage.read(storageKey, range),
    dispose: async () => undefined,
  };
}

async function sendOpenedFile(
  req: Request,
  res: Response,
  options: SendFileOptions,
  opened: OpenedRomFile,
): Promise<void> {
  const size = opened.size;
  const etag = options.etag;
  let rangeHeader = req.headers.range;
  const ifRange = req.headers["if-range"];

  if (req.method === "HEAD") {
    rangeHeader = undefined;
  } else if (rangeHeader !== undefined && ifRange !== undefined) {
    if (!etag || ifRange !== etag) rangeHeader = undefined;
  }

  const range = parseRange(rangeHeader, size);
  res.setHeader("Accept-Ranges", "bytes");
  if (etag) res.setHeader("ETag", etag);

  if (range.kind === "unsatisfiable") {
    res.setHeader("Content-Range", `bytes */${size}`);
    throw new ApiError(416, "RANGE_NOT_SATISFIABLE", "请求的文件范围无效", {
      size,
    });
  }

  let stream: Readable | undefined;
  if (req.method !== "HEAD") {
    stream = await opened.read(range.kind === "partial" ? range.range : undefined);
  }

  res.status(range.kind === "partial" ? 206 : 200);
  res.setHeader("Content-Type", options.contentType);
  res.setHeader(
    "Content-Disposition",
    contentDisposition(options.fileName, options.disposition),
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    res.setHeader(name, value);
  }
  if (range.kind === "partial") {
    res.setHeader(
      "Content-Range",
      `bytes ${range.range.start}-${range.range.end}/${size}`,
    );
    res.setHeader(
      "Content-Length",
      String(range.range.end - range.range.start + 1),
    );
  } else {
    res.setHeader("Content-Length", String(size));
  }

  if (!stream) {
    res.end();
    return;
  }

  try {
    await pipeline(stream, res);
  } catch (error) {
    stream.destroy();
    if (res.destroyed || res.headersSent) {
      res.destroy();
      return;
    }
    throw error;
  }
}

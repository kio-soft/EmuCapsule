import type { FileChecksums } from "./checksum";

export interface LocalFile {
  directory: string;
  name: string;
}

export interface StoredFile {
  name: string;
  size: number;
  modified?: number;
}

export interface DownloadStorage {
  /** 检查目录可写，并返回实际使用的目录标识。 */
  checkDirectory(directory: string): Promise<string>;
  size(file: LocalFile): Promise<number | null>;
  list(directory: string): Promise<StoredFile[]>;
  read(file: LocalFile, offset: number, length: number): Promise<Uint8Array>;
  /** 从指定偏移写入，偏移必须等于当前文件大小。 */
  write(file: LocalFile, offset: number, data: Uint8Array): Promise<void>;
  /** 删除文件；文件不存在时视为成功。 */
  remove(file: LocalFile): Promise<void>;
  flush(file: LocalFile): Promise<void>;
  /** 将临时文件发布为正式文件。replace 为 false 时不得覆盖已有文件。 */
  publish(from: LocalFile, to: LocalFile, replace: boolean): Promise<void>;
  checksum?(file: LocalFile, signal: AbortSignal): Promise<FileChecksums>;
}

export type DownloadStatus =
  | "queued"
  | "downloading"
  | "verifying"
  | "paused"
  | "retrying"
  | "completed"
  | "failed"
  | "verification-failed"
  | "link-only";

export interface DownloadRecord {
  id: string;
  serverUrl: string;
  kind: "rom" | "link";
  romId: string | null;
  releaseId: string | null;
  gameId: string | null;
  platformId: string | null;
  gameTitle: string;
  releaseTitle: string;
  fileName: string;
  size: number;
  crc32: string | null;
  sha1: string | null;
  status: DownloadStatus;
  downloaded: number;
  directory: string | null;
  /** 本次传输使用的临时目录。为空时与下载目录相同。 */
  tempDirectory: string | null;
  localFile: LocalFile | null;
  ownsFile: boolean;
  pendingFile: LocalFile | null;
  serverTaskId: string | null;
  retries: number;
  error: string | null;
  /** 丢弃临时文件后从头下载。 */
  resetPartial: boolean;
  /** 用户要求重新下载，不复用本机文件。 */
  forceDownload: boolean;
  /** 只重新校验已完成的文件。 */
  verifyOnly: boolean;
  reused: boolean;
  verified: boolean;
  link: { url: string; password: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

export interface DownloadRequest {
  romId: string;
  fileName: string;
  size: number;
  sha1?: string | null;
  crc32?: string | null;
  gameId?: string | null;
  platformId?: string | null;
  gameTitle?: string;
  releaseId?: string | null;
  releaseTitle?: string;
}

export interface RemoteChecksums {
  fileName: string;
  size: number;
  crc32: string | null;
  sha1: string | null;
}

export interface DownloadApi {
  register(serverUrl: string, romId: string, signal: AbortSignal): Promise<{ id: string }>;
  checksums(serverUrl: string, romId: string, signal: AbortSignal): Promise<RemoteChecksums>;
  content(
    serverUrl: string,
    romId: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response>;
  registerLink(
    serverUrl: string,
    releaseId: string,
  ): Promise<{ id: string; link: { url: string; password: string | null } | null }>;
}

export interface DownloadPersistence {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
}

export class DownloadError extends Error {
  constructor(
    message: string,
    public readonly kind: "network" | "http" | "directory" | "storage" | "verification" | "auth",
    public readonly status = 0,
  ) {
    super(message);
  }
}

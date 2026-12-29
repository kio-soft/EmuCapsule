import {
  Checksum,
  checksumMismatches,
  numberedFileName,
  safeFileName,
  type FileChecksums,
} from "./checksum";
import {
  DownloadError,
  type DownloadApi,
  type DownloadPersistence,
  type DownloadRecord,
  type DownloadRequest,
  type DownloadStorage,
  type LocalFile,
} from "./types";

export interface QueueState {
  tasks: DownloadRecord[];
  ready: boolean;
  directoryErrors: Record<string, string>;
  persistenceError: string;
  speeds: Record<string, number>;
}

export interface QueueDeps {
  storage: DownloadStorage;
  persistence: DownloadPersistence;
  api: DownloadApi;
  server: () => string;
  directory: () => string;
  tempDirectory: () => string;
  concurrency: () => number;
  enabled: () => boolean;
  retryDelay?: (attempt: number) => number;
  timeoutMs?: number;
}

interface Worker {
  controller: AbortController;
  stop: "pause" | "remove" | "suspend" | null;
  committing: boolean;
  promise: Promise<void>;
}

const CHUNK_SIZE = 512 * 1024;
export const MAX_AUTO_RETRIES = 3;

export function sameFile(a: LocalFile | null, b: LocalFile | null): boolean {
  return !!a && !!b && a.directory === b.directory && a.name === b.name;
}

export function partialFile(task: DownloadRecord): LocalFile | null {
  const directory = task.tempDirectory ?? task.directory;
  return directory === null
    ? null
    : { directory, name: `.emucapsule-${task.id}.part` };
}

function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败";
}

function aborted(): DOMException {
  return new DOMException("操作已停止", "AbortError");
}

function retryable(error: unknown): boolean {
  if (!(error instanceof DownloadError)) return false;
  return (
    error.kind === "network" ||
    (error.kind === "http" &&
      (error.status === 408 || error.status === 429 || error.status >= 500))
  );
}

export class DownloadQueue {
  readonly state: QueueState;
  private readonly workers = new Map<string, Worker>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly removing = new Set<string>();
  private readonly hashCache = new Map<string, FileChecksums>();
  private initializing: Promise<void> | null = null;
  private loaded = false;
  private saveChain: Promise<void> = Promise.resolve();
  private publishChain: Promise<void> = Promise.resolve();
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly deps: QueueDeps,
    wrap: (state: QueueState) => QueueState = (state) => state,
  ) {
    this.state = wrap({
      tasks: [],
      ready: false,
      directoryErrors: {},
      persistenceError: "",
      speeds: {},
    });
  }

  init(): Promise<void> {
    if (!this.initializing) this.initializing = this.load();
    return this.initializing;
  }

  private async load(): Promise<void> {
    try {
      const raw = await this.deps.persistence.load();
      if (raw) {
        const data = JSON.parse(raw) as { version?: number; tasks?: DownloadRecord[] };
        if (data.version !== 1 || !Array.isArray(data.tasks)) {
          throw new Error("下载记录格式无效");
        }
        const seen = new Set<string>();
        for (const task of data.tasks) {
          if (!task || typeof task.id !== "string" || !/^[a-zA-Z0-9-]+$/.test(task.id)) {
            throw new Error("下载记录格式无效");
          }
          const key = JSON.stringify([task.serverUrl, task.kind, task.kind === "rom" ? task.romId : task.releaseId]);
          if (seen.has(key)) continue;
          seen.add(key);
          if (["downloading", "verifying", "retrying"].includes(task.status)) {
            task.status = "queued";
          }
          if (task.tempDirectory === undefined) task.tempDirectory = null;
          this.state.tasks.push(task);
        }
      }
      this.loaded = true;
      this.state.ready = true;
      await this.persist();
      this.pump();
    } catch (error) {
      this.state.persistenceError = `无法读取或保存本机下载记录：${message(error)}`;
      throw new Error(this.state.persistenceError);
    }
  }

  private persist(): Promise<void> {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
    if (!this.loaded) return Promise.reject(new Error(this.state.persistenceError || "下载记录尚未加载"));
    const data = JSON.stringify({ version: 1, tasks: this.state.tasks });
    const next = this.saveChain.then(async () => {
      try {
        await this.deps.persistence.save(data);
        this.state.persistenceError = "";
      } catch (error) {
        this.state.persistenceError = `无法保存本机下载记录：${message(error)}`;
        throw new DownloadError(this.state.persistenceError, "storage");
      }
    });
    this.saveChain = next.catch(() => undefined);
    return next;
  }

  private saveSoon(): void {
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      void this.persist().catch(() => undefined);
    }, 1000);
  }

  private saveBackground(): void {
    void this.persist().catch(() => undefined);
  }

  async flush(): Promise<void> {
    await this.init();
    await this.persist();
  }

  findRom(romId: string): DownloadRecord | undefined {
    const server = this.deps.server();
    return this.state.tasks.find(
      (task) => task.kind === "rom" && task.serverUrl === server && task.romId === romId,
    );
  }

  private task(id: string): DownloadRecord {
    const task = this.state.tasks.find((item) => item.id === id);
    if (!task) throw new Error("找不到这条下载记录");
    return task;
  }

  private base(): DownloadRecord {
    const now = new Date().toISOString();
    return {
      id: newId(),
      serverUrl: this.deps.server(),
      kind: "rom",
      romId: null,
      releaseId: null,
      gameId: null,
      platformId: null,
      gameTitle: "",
      releaseTitle: "",
      fileName: "",
      size: 0,
      crc32: null,
      sha1: null,
      status: "queued",
      downloaded: 0,
      directory: null,
      tempDirectory: null,
      localFile: null,
      ownsFile: false,
      pendingFile: null,
      serverTaskId: null,
      retries: 0,
      error: null,
      resetPartial: false,
      forceDownload: false,
      verifyOnly: false,
      reused: false,
      verified: false,
      link: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async enqueue(request: DownloadRequest): Promise<{ task: DownloadRecord; duplicate: boolean }> {
    const server = this.deps.server();
    if (!this.loaded) await this.init();
    if (server !== this.deps.server()) throw new Error("服务端地址已更改，请重新下载");
    const existing = this.findRom(request.romId);
    if (existing) {
      if (this.removing.has(existing.id)) throw new Error("正在移除这条下载记录，请稍后重试");
      if (existing.status === "completed" && existing.localFile) {
        let missing = false;
        try {
          missing = (await this.deps.storage.size(existing.localFile)) === null;
        } catch {
          // 目录暂时不可用时保留原记录。
        }
        if (missing && existing.status === "completed" && this.state.tasks.includes(existing)) {
          await this.redownload(existing.id);
          return { task: existing, duplicate: false };
        }
      }
      return { task: existing, duplicate: true };
    }
    const record = this.base();
    Object.assign(record, {
      romId: request.romId,
      fileName: request.fileName,
      size: request.size,
      sha1: request.sha1 ?? null,
      crc32: request.crc32 ?? null,
      gameId: request.gameId ?? null,
      platformId: request.platformId ?? null,
      gameTitle: request.gameTitle ?? "",
      releaseId: request.releaseId ?? null,
      releaseTitle: request.releaseTitle ?? "",
    });
    this.state.tasks.push(record);
    const task = this.task(record.id);
    try {
      await this.persist();
    } catch (error) {
      const index = this.state.tasks.findIndex((item) => item.id === record.id);
      if (index >= 0) this.state.tasks.splice(index, 1);
      throw error;
    }
    this.pump();
    return { task, duplicate: false };
  }

  async enqueueLink(request: {
    releaseId: string;
    releaseTitle: string;
    gameId: string;
    gameTitle: string;
  }): Promise<{ duplicate: boolean }> {
    const server = this.deps.server();
    await this.init();
    if (server !== this.deps.server()) throw new Error("服务端地址已更改");
    const find = () =>
      this.state.tasks.find(
        (task) => task.kind === "link" && task.serverUrl === server && task.releaseId === request.releaseId,
      );
    if (find() || this.pendingLinks.has(JSON.stringify([server, request.releaseId]))) {
      return { duplicate: true };
    }
    const key = JSON.stringify([server, request.releaseId]);
    this.pendingLinks.add(key);
    try {
      const result = await this.deps.api.registerLink(server, request.releaseId);
      if (server !== this.deps.server()) throw new Error("服务端地址已更改");
      if (!result.link) throw new Error("这个发行没有可取得的整包链接");
      const record = this.base();
      Object.assign(record, {
        kind: "link",
        status: "link-only",
        releaseId: request.releaseId,
        releaseTitle: request.releaseTitle,
        gameId: request.gameId,
        gameTitle: request.gameTitle,
        serverTaskId: result.id,
        link: result.link,
      });
      this.state.tasks.push(record);
      try {
        await this.persist();
      } catch (error) {
        const index = this.state.tasks.findIndex((item) => item.id === record.id);
        if (index >= 0) this.state.tasks.splice(index, 1);
        throw error;
      }
      return { duplicate: false };
    } finally {
      this.pendingLinks.delete(key);
    }
  }

  private readonly pendingLinks = new Set<string>();

  private requestedDirectory(task: DownloadRecord): string {
    if (task.verifyOnly && task.localFile) return task.localFile.directory;
    return task.directory ?? this.deps.directory();
  }

  pump(): void {
    if (
      !this.loaded ||
      this.disposed ||
      this.authBlocked ||
      !this.deps.enabled() ||
      this.state.persistenceError
    ) {
      return;
    }
    const limit = Math.min(10, Math.max(1, this.deps.concurrency()));
    const server = this.deps.server();
    for (const task of this.state.tasks) {
      if (this.workers.size >= limit) break;
      if (task.status !== "queued" || task.serverUrl !== server) continue;
      if (this.workers.has(task.id) || this.removing.has(task.id)) continue;
      if (this.state.directoryErrors[this.requestedDirectory(task)]) continue;
      const pendingTemp = task.tempDirectory ?? (this.deps.tempDirectory() || this.requestedDirectory(task));
      if (this.state.directoryErrors[pendingTemp]) continue;
      if (
        task.sha1 &&
        !task.forceDownload &&
        [...this.workers.keys()].some((id) => {
          const other = this.state.tasks.find((item) => item.id === id);
          return other?.sha1?.toLowerCase() === task.sha1?.toLowerCase();
        })
      ) {
        continue;
      }
      this.start(task);
    }
  }

  private start(task: DownloadRecord): void {
    const worker: Worker = {
      controller: new AbortController(),
      stop: null,
      committing: false,
      promise: Promise.resolve(),
    };
    this.workers.set(task.id, worker);
    task.status = task.verifyOnly ? "verifying" : "downloading";
    task.error = null;
    task.updatedAt = new Date().toISOString();
    worker.promise = this.run(task, worker).finally(() => {
      this.workers.delete(task.id);
      delete this.state.speeds[task.id];
      task.updatedAt = new Date().toISOString();
      this.saveBackground();
      this.pump();
    });
  }

  private check(worker: Worker): void {
    if (worker.controller.signal.aborted) throw aborted();
  }

  private async disk<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof DownloadError) throw error;
      throw new DownloadError(`本机文件读写失败：${message(error)}`, "storage");
    }
  }

  private async hash(file: LocalFile, signal: AbortSignal): Promise<FileChecksums> {
    if (this.deps.storage.checksum) {
      try {
        return await this.deps.storage.checksum(file, signal);
      } catch (error) {
        if (signal.aborted) throw aborted();
        throw new DownloadError(`读取本机文件失败：${message(error)}`, "storage");
      }
    }
    const checksum = new Checksum();
    let offset = 0;
    for (;;) {
      if (signal.aborted) throw aborted();
      const data = await this.disk(() => this.deps.storage.read(file, offset, CHUNK_SIZE));
      if (data.length === 0) break;
      checksum.update(data);
      offset += data.length;
    }
    if (signal.aborted) throw aborted();
    return checksum.digest();
  }

  private async matches(file: LocalFile, task: DownloadRecord, worker: Worker): Promise<boolean> {
    const size = await this.deps.storage.size(file).catch(() => null);
    if (size === null || size !== task.size) return false;
    try {
      const actual = await this.hash(file, worker.controller.signal);
      return checksumMismatches(actual, task).length === 0;
    } catch (error) {
      if (worker.controller.signal.aborted) throw error;
      return false;
    }
  }

  private async findExisting(task: DownloadRecord, directory: string, worker: Worker): Promise<LocalFile | null> {
    const candidates: LocalFile[] = [];
    const add = (file: LocalFile | null): void => {
      if (file && !candidates.some((item) => sameFile(item, file))) candidates.push(file);
    };
    add(task.localFile);
    for (const other of this.state.tasks) {
      if (
        other.id !== task.id &&
        other.localFile &&
        other.status === "completed" &&
        other.size === task.size &&
        (!task.sha1 || !other.sha1 || other.sha1.toLowerCase() === task.sha1.toLowerCase())
      ) {
        add(other.localFile);
      }
    }
    const listing = await this.disk(() => this.deps.storage.list(directory));
    for (const file of listing) {
      if (file.size === task.size && !file.name.startsWith(".emucapsule-")) {
        add({ directory, name: file.name });
      }
    }
    for (const file of candidates) {
      this.check(worker);
      const info = file.directory === directory ? listing.find((item) => item.name === file.name) : undefined;
      const key =
        info?.modified !== undefined
          ? JSON.stringify([file.directory, file.name, info.size, info.modified])
          : null;
      const cached = key ? this.hashCache.get(key) : undefined;
      if (cached) {
        if (checksumMismatches(cached, task).length === 0) return file;
        continue;
      }
      const size = await this.deps.storage.size(file).catch(() => null);
      if (size !== task.size) continue;
      try {
        const actual = await this.hash(file, worker.controller.signal);
        if (key) this.hashCache.set(key, actual);
        if (checksumMismatches(actual, task).length === 0) return file;
      } catch (error) {
        if (worker.controller.signal.aborted) throw error;
      }
    }
    return null;
  }

  private complete(task: DownloadRecord, file: LocalFile, reused: boolean, owned: boolean): void {
    task.localFile = file;
    task.pendingFile = null;
    task.status = "completed";
    task.downloaded = task.size;
    task.error = null;
    task.verified = true;
    task.reused = reused;
    task.ownsFile = owned;
    task.forceDownload = false;
    task.resetPartial = false;
    task.verifyOnly = false;
    task.retries = 0;
  }

  private async run(task: DownloadRecord, worker: Worker): Promise<void> {
    const storage = this.deps.storage;
    const signal = worker.controller.signal;
    try {
      await this.persist();
      this.check(worker);

      if (task.verifyOnly) {
        if (!task.localFile) throw new DownloadError("本机文件不存在，请重新下载", "storage");
        const requested = task.localFile.directory;
        try {
          await storage.checkDirectory(requested);
        } catch (error) {
          this.block(task, requested, error);
          return;
        }
        const size = await this.disk(() => storage.size(task.localFile!));
        if (size === null) {
          task.verified = false;
          throw new DownloadError("本机文件不存在，请重新下载", "storage");
        }
        const actual = await this.hash(task.localFile, signal);
        this.check(worker);
        const mismatches = checksumMismatches(actual, task);
        if (mismatches.length) {
          task.verified = false;
          throw new DownloadError(`校验不一致：${mismatches.join("、")}`, "verification");
        }
        this.complete(task, task.localFile, task.reused, task.ownsFile);
        return;
      }

      const requested = this.requestedDirectory(task);
      let directory: string;
      try {
        directory = await storage.checkDirectory(requested);
      } catch (error) {
        if (signal.aborted) throw error;
        this.block(task, requested, error);
        return;
      }
      this.check(worker);
      task.directory = directory;
      const requestedTemp = task.tempDirectory ?? (this.deps.tempDirectory() || directory);
      try {
        task.tempDirectory = await storage.checkDirectory(requestedTemp);
      } catch (error) {
        if (signal.aborted) throw error;
        this.block(task, requestedTemp, error);
        return;
      }
      this.check(worker);
      const partial = partialFile(task)!;

      // 上次在发布文件后、保存完成状态前退出。
      if (task.pendingFile) {
        const partialSize = await this.disk(() => storage.size(partial));
        if (partialSize === null && (await this.matches(task.pendingFile, task, worker))) {
          this.complete(task, task.pendingFile, false, true);
          await this.persist();
          return;
        }
        task.pendingFile = null;
      }

      if (task.resetPartial) {
        await this.disk(() => storage.remove(partial));
        task.downloaded = 0;
        task.resetPartial = false;
        await this.persist();
      }
      this.check(worker);

      const romId = task.romId!;
      if (!task.serverTaskId) {
        const registration = await this.deps.api.register(task.serverUrl, romId, signal);
        task.serverTaskId = registration.id;
        await this.persist();
      }
      this.check(worker);
      const remote = await this.deps.api.checksums(task.serverUrl, romId, signal);
      this.check(worker);
      if (!Number.isSafeInteger(remote.size) || remote.size < 0) {
        throw new DownloadError("服务端返回的文件大小无效", "http");
      }
      const changed =
        (task.sha1 !== null && task.sha1.toLowerCase() !== (remote.sha1 ?? "").toLowerCase()) ||
        (task.crc32 !== null && task.crc32.toLowerCase() !== (remote.crc32 ?? "").toLowerCase()) ||
        task.size !== remote.size;
      if (changed) {
        await this.disk(() => storage.remove(partial));
        task.downloaded = 0;
      }
      task.fileName = remote.fileName;
      task.size = remote.size;
      task.crc32 = remote.crc32;
      task.sha1 = remote.sha1;

      if (!task.forceDownload) {
        const conflict = [...this.workers.keys()].some((id) => {
          if (id === task.id) return false;
          const other = this.state.tasks.find((item) => item.id === id);
          return !!task.sha1 && other?.sha1?.toLowerCase() === task.sha1.toLowerCase();
        });
        if (conflict) {
          task.status = "queued";
          return;
        }
        const existing = await this.findExisting(task, directory, worker);
        this.check(worker);
        if (existing) {
          const owned =
            (sameFile(task.localFile, existing) && task.ownsFile) ||
            this.state.tasks.some((other) => other.ownsFile && sameFile(other.localFile, existing));
          await this.disk(() => storage.remove(partial));
          this.complete(task, existing, true, owned);
          await this.persist();
          return;
        }
      }

      let offset = (await this.disk(() => storage.size(partial))) ?? 0;
      if (offset > task.size) {
        await this.disk(() => storage.remove(partial));
        offset = 0;
      }
      task.downloaded = offset;
      const existingPartial = await this.disk(() => storage.size(partial));
      if (existingPartial === null || offset < task.size) {
        await this.transfer(task, partial, offset, worker);
      }
      this.check(worker);
      await this.disk(() => storage.flush(partial));
      task.status = "verifying";
      delete this.state.speeds[task.id];
      await this.persist();

      const actual = await this.hash(partial, signal);
      this.check(worker);
      const mismatches = checksumMismatches(actual, task);
      if (mismatches.length) {
        task.verified = false;
        throw new DownloadError(`校验不一致：${mismatches.join("、")}`, "verification");
      }

      await this.serializePublish(async () => {
        this.check(worker);
        worker.committing = true;
        let target: LocalFile | null = null;
        let replace = false;
        const previous = task.localFile;
        if (previous && previous.directory === directory && task.ownsFile) {
          const sharedDifferent = this.state.tasks.some(
            (other) =>
              other.id !== task.id &&
              sameFile(other.localFile, previous) &&
              (other.sha1 !== task.sha1 || other.crc32 !== task.crc32 || other.size !== task.size),
          );
          if (!sharedDifferent) {
            target = previous;
            replace = true;
          }
        }
        const files = await this.disk(() => storage.list(directory));
        if (!target) {
          const base = safeFileName(task.fileName);
          for (let index = 0; ; index++) {
            const name = numberedFileName(base, index);
            const candidate = { directory, name };
            const exists =
              files.some((file) => file.name.toLowerCase() === name.toLowerCase()) ||
              (await this.disk(() => storage.size(candidate))) !== null;
            if (!exists) {
              target = candidate;
              break;
            }
          }
        }
        task.pendingFile = target;
        await this.persist();
        await this.disk(() => storage.publish(partial, target!, replace));
        this.hashCache.clear();
        this.complete(task, target, false, true);
        await this.persist();
      });
    } catch (error) {
      const partial = partialFile(task);
      if (partial && !task.verifyOnly && task.status !== "completed") {
        await storage.flush(partial).catch(() => undefined);
        const size = await storage.size(partial).catch(() => null);
        if (size !== null) task.downloaded = size;
        else if (task.resetPartial) task.downloaded = 0;
      }
      if (task.status === "completed") {
        task.error = `文件已保存，但下载记录保存失败：${message(error)}`;
        return;
      }
      if (worker.stop === "pause") {
        task.status = "paused";
        task.error = null;
      } else if (worker.stop === "suspend") {
        task.status = "queued";
        task.error = null;
      } else if (worker.stop === "remove") {
        task.status = "paused";
      } else if (error instanceof DownloadError && error.kind === "auth") {
        task.status = "queued";
        task.error = "登录已失效，请重新登录后继续下载";
        this.authBlocked = true;
      } else if (error instanceof DownloadError && error.kind === "verification") {
        task.status = "verification-failed";
        task.verified = false;
        task.error = error.message;
      } else if (retryable(error) && task.retries < MAX_AUTO_RETRIES) {
        task.retries++;
        task.status = "retrying";
        task.error = `${message(error)}，将自动重试（${task.retries}/${MAX_AUTO_RETRIES}）`;
        const delay = this.deps.retryDelay?.(task.retries) ?? 1000 * 2 ** (task.retries - 1);
        const timer = setTimeout(() => {
          this.timers.delete(task.id);
          if (task.status === "retrying") {
            task.status = "queued";
            this.saveBackground();
            this.pump();
          }
        }, delay);
        this.timers.set(task.id, timer);
      } else {
        task.status = "failed";
        task.error = message(error);
      }
    }
  }

  private authBlocked = false;

  private block(task: DownloadRecord, directory: string, error: unknown): void {
    this.state.directoryErrors[directory] = `目录不可写，未开始传输：${message(error)}`;
    task.status = "queued";
    task.error = this.state.directoryErrors[directory]!;
  }

  private serializePublish(action: () => Promise<void>): Promise<void> {
    const next = this.publishChain.then(action);
    this.publishChain = next.catch(() => undefined);
    return next;
  }

  private async transfer(
    task: DownloadRecord,
    partial: LocalFile,
    initialOffset: number,
    worker: Worker,
  ): Promise<void> {
    const storage = this.deps.storage;
    let offset = initialOffset;
    let restarted = false;

    for (;;) {
      this.check(worker);
      const attempt = new AbortController();
      const forward = () => attempt.abort();
      worker.controller.signal.addEventListener("abort", forward, { once: true });
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clear = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
      };
      const arm = () => {
        clear();
        timer = setTimeout(() => {
          timedOut = true;
          attempt.abort();
        }, this.deps.timeoutMs ?? 60000);
      };
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const buffer = new Uint8Array(CHUNK_SIZE);
      let used = 0;
      let lastFlush = Date.now();
      let lastWrite = Date.now();
      let lastTime = Date.now();
      let lastBytes = offset;

      const writeBuffer = async (): Promise<void> => {
        if (used === 0) return;
        const data = buffer.slice(0, used);
        used = 0;
        lastWrite = Date.now();
        await this.disk(() => storage.write(partial, offset, data));
        offset += data.length;
        task.downloaded = offset;
        const now = Date.now();
        if (now - lastTime >= 500) {
          this.state.speeds[task.id] = ((offset - lastBytes) * 1000) / (now - lastTime);
          lastTime = now;
          lastBytes = offset;
        }
        if (now - lastFlush >= 2000) {
          await this.disk(() => storage.flush(partial));
          lastFlush = now;
        }
        this.saveSoon();
      };

      try {
        const headers: Record<string, string> = {};
        if (offset > 0) {
          headers.Range = `bytes=${offset}-`;
          if (task.sha1) headers["If-Range"] = `"${task.sha1}"`;
        }
        arm();
        const response = await this.deps.api.content(task.serverUrl, task.romId!, headers, attempt.signal);
        clear();
        this.check(worker);

        if (response.status === 416) {
          await response.body?.cancel().catch(() => undefined);
          if (restarted) throw new DownloadError("服务端无法继续传输这个文件，请重新下载", "http", 416);
          restarted = true;
          await this.disk(() => storage.remove(partial));
          offset = 0;
          task.downloaded = 0;
          continue;
        }

        for (const [header, expected] of [
          ["X-Checksum-Crc32", task.crc32],
          ["X-Checksum-Sha1", task.sha1],
        ] as const) {
          const actual = response.headers.get(header);
          if (actual && expected && actual.toLowerCase() !== expected.toLowerCase()) {
            await response.body?.cancel().catch(() => undefined);
            throw new DownloadError("校验不一致：服务端返回的校验信息已变化", "verification");
          }
        }

        if (response.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
          if (
            !range ||
            Number(range[1]) !== offset ||
            Number(range[3]) !== task.size ||
            Number(range[2]) !== task.size - 1
          ) {
            await response.body?.cancel().catch(() => undefined);
            throw new DownloadError("服务端返回的续传范围不正确", "http", 206);
          }
        } else if (response.status === 200) {
          await this.disk(() => storage.remove(partial));
          offset = 0;
          task.downloaded = 0;
        } else {
          await response.body?.cancel().catch(() => undefined);
          throw new DownloadError(`下载失败（${response.status}）`, "http", response.status);
        }

        if (response.body) {
          reader = response.body.getReader();
          for (;;) {
            arm();
            let result: ReadableStreamReadResult<Uint8Array>;
            try {
              result = await reader.read();
            } catch (error) {
              if (worker.controller.signal.aborted) throw aborted();
              throw new DownloadError(timedOut ? "网络中断：下载超时" : "网络中断", "network");
            } finally {
              clear();
            }
            if (result.done) break;
            const chunk = result.value;
            if (offset + used + chunk.length > task.size) {
              throw new DownloadError("校验不一致：文件大小超出预期", "verification");
            }
            let position = 0;
            while (position < chunk.length) {
              const take = Math.min(CHUNK_SIZE - used, chunk.length - position);
              buffer.set(chunk.subarray(position, position + take), used);
              used += take;
              position += take;
              if (used === CHUNK_SIZE) await writeBuffer();
            }
            if (used > 0 && Date.now() - lastWrite >= 250) await writeBuffer();
            this.check(worker);
          }
        }
        await writeBuffer();
        if (offset === 0 && task.size === 0) {
          await this.disk(() => storage.write(partial, 0, new Uint8Array()));
        }
        if (offset < task.size) {
          throw new DownloadError("网络中断：文件传输未完成", "network");
        }
        return;
      } catch (error) {
        // 暂停或网络中断时，保存已经收到的数据。
        if (
          used > 0 &&
          !(error instanceof DownloadError && (error.kind === "verification" || error.kind === "storage"))
        ) {
          await writeBuffer();
        }
        if (worker.controller.signal.aborted) throw aborted();
        if (timedOut) throw new DownloadError("网络中断：下载超时", "network");
        if (error instanceof DownloadError) throw error;
        throw new DownloadError(`网络中断：${message(error)}`, "network");
      } finally {
        clear();
        worker.controller.signal.removeEventListener("abort", forward);
        if (reader) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      }
    }
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  async pause(id: string): Promise<void> {
    const task = this.task(id);
    const worker = this.workers.get(id);
    if (!["queued", "downloading", "verifying", "retrying"].includes(task.status)) return;
    if (worker?.committing) {
      await worker.promise;
      return;
    }
    this.clearTimer(id);
    if (worker) {
      worker.stop = "pause";
      worker.controller.abort();
      task.status = "paused";
      await this.persist();
      await worker.promise;
    } else {
      task.status = "paused";
      task.error = null;
    }
    await this.persist();
  }

  async resume(id: string): Promise<void> {
    const task = this.task(id);
    if (task.status !== "paused") return;
    const worker = this.workers.get(id);
    if (worker) await worker.promise;
    if (task.status !== "paused" || this.removing.has(id)) return;
    task.status = "queued";
    task.error = null;
    delete this.state.directoryErrors[this.requestedDirectory(task)];
    await this.persist();
    this.pump();
  }

  async retry(id: string): Promise<void> {
    const task = this.task(id);
    if (task.status === "verification-failed") {
      await this.redownload(id);
      return;
    }
    if (task.status !== "failed" && task.status !== "retrying") return;
    const worker = this.workers.get(id);
    if (worker) await worker.promise;
    if (this.removing.has(id)) return;
    if (task.status !== "failed" && task.status !== "retrying") return;
    this.clearTimer(id);
    task.status = "queued";
    task.retries = 0;
    task.error = null;
    delete this.state.directoryErrors[this.requestedDirectory(task)];
    await this.persist();
    this.pump();
  }

  async redownload(id: string): Promise<void> {
    const task = this.task(id);
    if (task.kind !== "rom" || this.removing.has(id)) return;
    const worker = this.workers.get(id);
    if (worker) {
      if (worker.committing) await worker.promise;
      else {
        worker.stop = "pause";
        worker.controller.abort();
        await worker.promise;
      }
    }
    this.clearTimer(id);
    if (this.removing.has(id) || !this.state.tasks.includes(task)) return;

    // 尚未发布的临时文件在下次开始时删除。若目录已更改，先清理原目录。
    const partial = partialFile(task);
    if (partial) {
      try {
        await this.deps.storage.remove(partial);
      } catch (error) {
        task.resetPartial = true;
        task.status = "failed";
        task.error = `无法清理临时文件：${message(error)}`;
        await this.persist();
        throw error;
      }
    }
    task.directory = null;
    task.tempDirectory = null;
    task.pendingFile = null;
    task.downloaded = 0;
    task.resetPartial = true;
    task.forceDownload = true;
    task.verifyOnly = false;
    task.verified = false;
    task.retries = 0;
    task.error = null;
    task.status = "queued";
    task.serverTaskId = null;
    delete this.state.directoryErrors[this.deps.directory()];
    await this.persist();
    this.pump();
  }

  async verify(id: string): Promise<void> {
    const task = this.task(id);
    if (task.kind !== "rom" || !task.localFile) throw new Error("没有可校验的本机文件");
    if (!["completed", "failed", "verification-failed"].includes(task.status)) return;
    if (this.workers.has(id) || this.removing.has(id)) return;
    task.verifyOnly = true;
    task.status = "queued";
    task.error = null;
    task.retries = 0;
    await this.persist();
    this.pump();
  }

  private current(): DownloadRecord[] {
    return this.state.tasks.filter((task) => task.serverUrl === this.deps.server());
  }

  async pauseAll(): Promise<void> {
    const tasks = this.current().filter((task) =>
      ["queued", "downloading", "verifying", "retrying"].includes(task.status),
    );
    // 先暂停尚未运行的任务，避免释放并发位置后又启动新任务。
    for (const task of tasks) {
      if (!this.workers.has(task.id)) {
        this.clearTimer(task.id);
        task.status = "paused";
        task.error = null;
      }
    }
    await Promise.all(
      tasks.filter((task) => this.workers.has(task.id)).map((task) => this.pause(task.id)),
    );
    await this.persist();
  }

  async resumeAll(): Promise<void> {
    await Promise.all(
      this.current()
        .filter((task) => task.status === "paused")
        .map((task) => this.resume(task.id)),
    );
  }

  async retryFailed(): Promise<void> {
    await Promise.all(
      this.current()
        .filter((task) => task.status === "failed" || task.status === "verification-failed")
        .map((task) => this.retry(task.id)),
    );
  }

  async remove(id: string): Promise<void> {
    const task = this.task(id);
    if (this.removing.has(id)) return;
    this.removing.add(id);
    try {
      this.clearTimer(id);
      const worker = this.workers.get(id);
      if (worker) {
        if (!worker.committing) {
          worker.stop = "remove";
          worker.controller.abort();
        }
        await worker.promise;
      }
      const partial = partialFile(task);
      if (partial) await this.deps.storage.remove(partial);
      const index = this.state.tasks.findIndex((item) => item.id === id);
      if (index >= 0) this.state.tasks.splice(index, 1);
      try {
        await this.persist();
      } catch (error) {
        this.state.tasks.splice(Math.min(index, this.state.tasks.length), 0, task);
        if (["queued", "downloading", "verifying", "retrying"].includes(task.status)) {
          task.status = "paused";
        }
        throw error;
      }
    } finally {
      this.removing.delete(id);
      this.pump();
    }
  }

  async clear(completedOnly = false): Promise<void> {
    const tasks = this.current().filter((task) => !completedOnly || task.status === "completed");
    const errors: string[] = [];
    // 先停止所有待清除任务，避免移除一个任务后启动另一个。
    for (const task of tasks) {
      if (["queued", "downloading", "verifying", "retrying"].includes(task.status)) {
        this.clearTimer(task.id);
        const worker = this.workers.get(task.id);
        if (worker && !worker.committing) {
          worker.stop = "pause";
          worker.controller.abort();
        }
        if (!worker?.committing) task.status = "paused";
      }
    }
    for (const task of tasks) {
      try {
        await this.remove(task.id);
      } catch (error) {
        errors.push(`${task.fileName || task.releaseTitle}：${message(error)}`);
      }
    }
    if (errors.length) throw new Error(errors.join("；"));
  }

  async suspend(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [id, timer] of this.timers) {
      clearTimeout(timer);
      const task = this.state.tasks.find((item) => item.id === id);
      if (task?.status === "retrying") task.status = "queued";
    }
    this.timers.clear();
    for (const worker of this.workers.values()) {
      if (!worker.committing && worker.stop === null) {
        worker.stop = "suspend";
        worker.controller.abort();
      }
      pending.push(worker.promise);
    }
    await Promise.all(pending);
    if (this.loaded) await this.persist();
  }

  async recheck(): Promise<void> {
    await this.init();
    this.state.directoryErrors = {};
    for (const task of this.state.tasks) {
      if (task.status === "queued") task.error = null;
    }
    this.authBlocked = false;
    await this.persist();
    this.pump();
  }

  settingsChanged(): void {
    this.state.directoryErrors = {};
    for (const task of this.state.tasks) {
      if (task.status === "queued") task.error = null;
    }
    this.pump();
  }

  sessionChanged(): void {
    this.authBlocked = false;
    this.pump();
  }

  get isAuthBlocked(): boolean {
    return this.authBlocked;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.suspend();
  }
}

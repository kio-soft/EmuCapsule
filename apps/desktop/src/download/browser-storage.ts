import type { DownloadStorage, LocalFile, StoredFile } from "./types";

interface PermissionHandle {
  queryPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
}

interface WritableFile {
  seek(position: number): Promise<void>;
  write(data: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FileHandle {
  kind: "file";
  name: string;
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<WritableFile>;
}

export interface DirectoryHandle extends PermissionHandle {
  kind: "directory";
  name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandle>;
  removeEntry(name: string): Promise<void>;
  values(): AsyncIterable<FileHandle | DirectoryHandle>;
}

interface FileMeta {
  key: string;
  directory: string;
  name: string;
  size: number;
  modified: number;
}

interface Chunk {
  file: string;
  offset: number;
  data: Uint8Array;
}

const DB_NAME = "emucapsule-downloads";

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("浏览器存储操作失败"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("浏览器存储事务已中止"));
    tx.onerror = () => {
      // 由 abort 事件返回最终错误。
    };
  });
}

function fileKey(file: LocalFile): string {
  return JSON.stringify([file.directory, file.name]);
}

function chunkRange(key: string): IDBKeyRange {
  return IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
}

function copyBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(data.length);
  result.set(data);
  return result;
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== "undefined" && "showDirectoryPicker" in window;
}

export class BrowserStorage implements DownloadStorage {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly writers = new Map<string, WritableFile>();

  private db(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          const files = db.createObjectStore("files", { keyPath: "key" });
          files.createIndex("directory", "directory");
          db.createObjectStore("chunks", { keyPath: ["file", "offset"] });
          db.createObjectStore("handles");
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("无法打开浏览器存储"));
        request.onblocked = () => reject(new Error("浏览器存储被其他页面占用"));
      }).catch((error: unknown) => {
        this.dbPromise = null;
        throw error;
      });
    }
    return this.dbPromise;
  }

  private async transaction<T>(
    stores: string[],
    mode: IDBTransactionMode,
    action: (tx: IDBTransaction) => Promise<T> | T,
  ): Promise<T> {
    const db = await this.db();
    const tx = db.transaction(stores, mode);
    const done = transactionDone(tx);
    void done.catch(() => undefined);
    try {
      const result = await action(tx);
      await done;
      return result;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // 事务可能已经结束。
      }
      throw error;
    }
  }

  async pickDirectory(): Promise<string> {
    const picker = (
      window as unknown as {
        showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<DirectoryHandle>;
      }
    ).showDirectoryPicker;
    if (!picker) throw new Error("当前浏览器不支持选择本机目录");
    const handle = await picker.call(window, { mode: "readwrite" });
    const existing = await this.transaction(["handles"], "readonly", async (tx) => {
      const store = tx.objectStore("handles");
      const [keys, values] = await Promise.all([
        requestResult(store.getAllKeys()),
        requestResult(store.getAll()),
      ]);
      return keys.map((key, index) => ({ key: String(key), handle: values[index] as DirectoryHandle }));
    });
    for (const item of existing) {
      const comparable = item.handle as DirectoryHandle & {
        isSameEntry?: (other: DirectoryHandle) => Promise<boolean>;
      };
      if (comparable.isSameEntry && (await comparable.isSameEntry(handle))) return item.key;
    }
    const id = `browser:${crypto.randomUUID()}:${handle.name}`;
    await this.transaction(["handles"], "readwrite", (tx) => {
      tx.objectStore("handles").put(handle, id);
    });
    return id;
  }

  private async directoryHandle(directory: string): Promise<DirectoryHandle> {
    if (!directory.startsWith("browser:")) {
      throw new Error("浏览器无法直接使用输入的路径，请在设置页选择目录，或清空此项以使用浏览器存储");
    }
    const handle = await this.transaction(["handles"], "readonly", (tx) =>
      requestResult(tx.objectStore("handles").get(directory)),
    );
    if (!handle) throw new Error("找不到之前选择的目录，请重新选择");
    return handle as DirectoryHandle;
  }

  async requestPermission(directory: string): Promise<void> {
    if (!directory) return;
    const handle = await this.directoryHandle(directory);
    const permission = await handle.requestPermission({ mode: "readwrite" });
    if (permission !== "granted") throw new Error("未获得下载目录的写入权限");
  }

  private async writableDirectory(directory: string): Promise<DirectoryHandle> {
    const handle = await this.directoryHandle(directory);
    if ((await handle.queryPermission({ mode: "readwrite" })) !== "granted") {
      throw new Error("需要重新授权访问下载目录，请点击「授权目录」");
    }
    return handle;
  }

  async checkDirectory(directory: string): Promise<string> {
    if (!directory) {
      await this.db();
      return "";
    }
    const handle = await this.writableDirectory(directory);
    const probe = `.emucapsule-probe-${crypto.randomUUID()}.part`;
    try {
      const file = await handle.getFileHandle(probe, { create: true });
      const writer = await file.createWritable();
      await writer.write(new Uint8Array([1]));
      await writer.close();
    } finally {
      await handle.removeEntry(probe).catch(() => undefined);
    }
    return directory;
  }

  async size(file: LocalFile): Promise<number | null> {
    if (file.directory) {
      const handle = await this.writableDirectory(file.directory);
      try {
        const entry = await handle.getFileHandle(file.name);
        const saved = await entry.getFile();
        const writer = this.writers.get(fileKey(file));
        if (writer) {
          await this.flush(file);
          return (await entry.getFile()).size;
        }
        return saved.size;
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
    }
    return this.transaction(["files"], "readonly", async (tx) => {
      const meta = (await requestResult(tx.objectStore("files").get(fileKey(file)))) as FileMeta | undefined;
      return meta ? meta.size : null;
    });
  }

  async list(directory: string): Promise<StoredFile[]> {
    if (directory) {
      const handle = await this.writableDirectory(directory);
      const result: StoredFile[] = [];
      for await (const entry of handle.values()) {
        if (entry.kind === "file") {
          const file = await entry.getFile();
          result.push({ name: entry.name, size: file.size, modified: file.lastModified });
        } else {
          // 同名目录也要避免冲突。
          result.push({ name: entry.name, size: -1 });
        }
      }
      return result;
    }
    return this.transaction(["files"], "readonly", async (tx) => {
      const files = (await requestResult(
        tx.objectStore("files").index("directory").getAll(directory),
      )) as FileMeta[];
      return files.map(({ name, size, modified }) => ({ name, size, modified }));
    });
  }

  async read(file: LocalFile, offset: number, length: number): Promise<Uint8Array> {
    if (file.directory) {
      await this.flush(file);
      const handle = await this.writableDirectory(file.directory);
      const entry = await handle.getFileHandle(file.name);
      const data = await entry.getFile();
      return new Uint8Array(await data.slice(offset, offset + length).arrayBuffer());
    }
    return this.transaction(["files", "chunks"], "readonly", async (tx) => {
      const key = fileKey(file);
      const meta = (await requestResult(tx.objectStore("files").get(key))) as FileMeta | undefined;
      if (!meta) throw new Error("本机文件不存在");
      const end = Math.min(meta.size, offset + length);
      if (offset >= end) return new Uint8Array();
      const chunks = tx.objectStore("chunks");
      const output = new Uint8Array(end - offset);
      await new Promise<void>((resolve, reject) => {
        const previous = chunks.openCursor(IDBKeyRange.bound([key, 0], [key, offset]), "prev");
        previous.onerror = () => reject(previous.error);
        previous.onsuccess = () => {
          const first = previous.result;
          const start = first ? (first.value as Chunk).offset : 0;
          const cursor = chunks.openCursor(IDBKeyRange.bound([key, start], [key, end]));
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const current = cursor.result;
            if (!current) {
              resolve();
              return;
            }
            const chunk = current.value as Chunk;
            const from = Math.max(offset, chunk.offset);
            const to = Math.min(end, chunk.offset + chunk.data.length);
            if (to > from) {
              output.set(chunk.data.subarray(from - chunk.offset, to - chunk.offset), from - offset);
            }
            if (chunk.offset + chunk.data.length >= end) resolve();
            else current.continue();
          };
        };
      });
      return output;
    });
  }

  async write(file: LocalFile, offset: number, data: Uint8Array): Promise<void> {
    const key = fileKey(file);
    if (file.directory) {
      const handle = await this.writableDirectory(file.directory);
      let writer = this.writers.get(key);
      if (!writer) {
        const entry = await handle.getFileHandle(file.name, { create: true });
        const size = (await entry.getFile()).size;
        if (size !== offset) throw new Error("临时文件大小已变化");
        writer = await entry.createWritable({ keepExistingData: true });
        this.writers.set(key, writer);
        await writer.seek(offset);
      }
      await writer.write(copyBytes(data));
      return;
    }
    await this.transaction(["files", "chunks"], "readwrite", async (tx) => {
      const files = tx.objectStore("files");
      const meta = (await requestResult(files.get(key))) as FileMeta | undefined;
      if ((meta?.size ?? 0) !== offset) throw new Error("临时文件大小已变化");
      if (data.length > 0) {
        tx.objectStore("chunks").put({ file: key, offset, data: copyBytes(data) } satisfies Chunk);
      }
      files.put({
        key,
        directory: file.directory,
        name: file.name,
        size: offset + data.length,
        modified: Date.now(),
      } satisfies FileMeta);
    });
  }

  async flush(file: LocalFile): Promise<void> {
    const key = fileKey(file);
    const writer = this.writers.get(key);
    if (!writer) return;
    this.writers.delete(key);
    await writer.close();
  }

  async remove(file: LocalFile): Promise<void> {
    const key = fileKey(file);
    if (file.directory) {
      const handle = await this.writableDirectory(file.directory);
      const writer = this.writers.get(key);
      if (writer) {
        this.writers.delete(key);
        await writer.abort().catch(() => undefined);
      }
      try {
        await handle.removeEntry(file.name);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      return;
    }
    await this.transaction(["files", "chunks"], "readwrite", (tx) => {
      tx.objectStore("files").delete(key);
      tx.objectStore("chunks").delete(chunkRange(key));
    });
  }

  private async writePublished(file: LocalFile, source: Blob): Promise<void> {
    await this.remove(file);
    let offset = 0;
    const reader = source.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await this.write(file, offset, value);
        offset += value.length;
      }
    } finally {
      reader.releaseLock();
    }
    await this.flush(file);
  }

  async publish(from: LocalFile, to: LocalFile, replace: boolean): Promise<void> {
    if (from.directory || to.directory) {
      await this.flush(from);
      const source = from.directory
        ? await (await (await this.writableDirectory(from.directory)).getFileHandle(from.name)).getFile()
        : await this.blob(from);
      const targetDirectory = to.directory ? await this.writableDirectory(to.directory) : null;
      let exists = (await this.size(to)) !== null;
      if (exists && !replace) throw new Error("目标文件已存在");

      // 浏览器目录接口不保证支持移动，因此先复制并提交目标文件。
      try {
        if (targetDirectory) {
          const target = await targetDirectory.getFileHandle(to.name, { create: true });
          const writer = await target.createWritable();
          try {
            const stream = source.stream().getReader();
            try {
              for (;;) {
                const { done, value } = await stream.read();
                if (done) break;
                await writer.write(copyBytes(value));
              }
            } finally {
              stream.releaseLock();
            }
            await writer.close();
          } catch (error) {
            await writer.abort().catch(() => undefined);
            if (!exists) await targetDirectory.removeEntry(to.name).catch(() => undefined);
            throw error;
          }
        } else {
          await this.writePublished(to, source);
        }
      } catch (error) {
        throw error;
      }
      await this.remove(from);
      return;
    }

    await this.transaction(["files", "chunks"], "readwrite", async (tx) => {
      const files = tx.objectStore("files");
      const chunks = tx.objectStore("chunks");
      const fromKey = fileKey(from);
      const toKey = fileKey(to);
      const source = (await requestResult(files.get(fromKey))) as FileMeta | undefined;
      const target = (await requestResult(files.get(toKey))) as FileMeta | undefined;
      if (!source) throw new Error("临时文件不存在");
      if (target && !replace) throw new Error("目标文件已存在");
      if (target) {
        files.delete(toKey);
        chunks.delete(chunkRange(toKey));
      }
      await new Promise<void>((resolve, reject) => {
        const cursor = chunks.openCursor(chunkRange(fromKey));
        cursor.onerror = () => reject(cursor.error);
        cursor.onsuccess = () => {
          const current = cursor.result;
          if (!current) {
            resolve();
            return;
          }
          const chunk = current.value as Chunk;
          chunks.put({ ...chunk, file: toKey } satisfies Chunk);
          current.delete();
          current.continue();
        };
      });
      files.delete(fromKey);
      files.put({ ...source, key: toKey, name: to.name, modified: Date.now() } satisfies FileMeta);
    });
  }

  async blob(file: LocalFile): Promise<Blob> {
    if (file.directory) {
      await this.flush(file);
      const handle = await this.writableDirectory(file.directory);
      return (await handle.getFileHandle(file.name)).getFile();
    }
    const parts: BlobPart[] = [];
    let offset = 0;
    for (;;) {
      const data = await this.read(file, offset, 4 * 1024 * 1024);
      if (!data.length) break;
      parts.push(copyBytes(data));
      offset += data.length;
    }
    return new Blob(parts, { type: "application/octet-stream" });
  }
}

export function directoryLabel(directory: string | null): string {
  if (directory === null) return "尚未指定";
  if (!directory) return "浏览器存储";
  if (directory.startsWith("browser:")) {
    return directory.slice(directory.indexOf(":", 8) + 1);
  }
  return directory;
}

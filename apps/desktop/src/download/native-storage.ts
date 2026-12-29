import type { DownloadPersistence, DownloadStorage, LocalFile, StoredFile } from "./types";

interface TauriWindow {
  __TAURI__?: {
    core: {
      invoke<T>(
        command: string,
        args?: unknown,
        options?: { headers: Record<string, string> },
      ): Promise<T>;
    };
  };
  __TAURI_INTERNALS__?: unknown;
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && !!(window as unknown as TauriWindow).__TAURI_INTERNALS__;
}

export async function invoke<T>(
  command: string,
  args?: unknown,
  options?: { headers: Record<string, string> },
): Promise<T> {
  const core = (window as unknown as TauriWindow).__TAURI__?.core;
  if (!core) throw new Error("桌面端文件接口不可用");
  try {
    return await core.invoke<T>(command, args, options);
  } catch (error) {
    throw new Error(typeof error === "string" ? error : error instanceof Error ? error.message : "桌面端操作失败");
  }
}

export class NativeStorage implements DownloadStorage {
  checkDirectory(directory: string): Promise<string> {
    return invoke("download_check_directory", { directory });
  }
  size(file: LocalFile): Promise<number | null> {
    return invoke("download_size", { file });
  }
  list(directory: string): Promise<StoredFile[]> {
    return invoke("download_list", { directory });
  }
  async read(file: LocalFile, offset: number, length: number): Promise<Uint8Array> {
    const data = await invoke<ArrayBuffer>("download_read", { file, offset, length });
    return new Uint8Array(data);
  }
  write(file: LocalFile, offset: number, data: Uint8Array): Promise<void> {
    return invoke("download_write", data, {
      headers: {
        "x-directory": encodeURIComponent(file.directory),
        "x-name": encodeURIComponent(file.name),
        "x-offset": String(offset),
      },
    });
  }
  flush(file: LocalFile): Promise<void> {
    return invoke("download_flush", { file });
  }
  remove(file: LocalFile): Promise<void> {
    return invoke("download_remove", { file });
  }
  publish(from: LocalFile, to: LocalFile, replace: boolean): Promise<void> {
    return invoke("download_publish", { from, to, replace });
  }
  reveal(file: LocalFile): Promise<void> {
    return invoke("download_reveal", { file });
  }
}

export const nativePersistence: DownloadPersistence = {
  load: () => invoke("download_load_records"),
  save: (data) => invoke("download_save_records", { data }),
};

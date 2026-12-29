import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { Checksum, safeFileName } from "./checksum";
import { DownloadQueue } from "./queue";
import {
  DownloadError,
  type DownloadRecord,
  type DownloadStorage,
  type LocalFile,
} from "./types";

function bytes(length: number, seed = 1): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 256);
}

function sum(data: Uint8Array) {
  const hash = new Checksum();
  hash.update(data);
  return hash.digest();
}

class MemoryStorage implements DownloadStorage {
  files = new Map<string, Uint8Array>();
  blocked = new Set<string>();

  key(file: LocalFile): string {
    return `${file.directory}/${file.name}`;
  }
  async checkDirectory(directory: string): Promise<string> {
    if (this.blocked.has(directory)) throw new Error("权限不足");
    return directory;
  }
  async size(file: LocalFile): Promise<number | null> {
    return this.files.get(this.key(file))?.length ?? null;
  }
  async list(directory: string) {
    return [...this.files.entries()]
      .filter(([key]) => key.startsWith(`${directory}/`))
      .map(([key, data]) => ({ name: key.slice(directory.length + 1), size: data.length }));
  }
  async read(file: LocalFile, offset: number, length: number): Promise<Uint8Array> {
    const data = this.files.get(this.key(file));
    if (!data) throw new Error("文件不存在");
    return data.slice(offset, offset + length);
  }
  async write(file: LocalFile, offset: number, data: Uint8Array): Promise<void> {
    const previous = this.files.get(this.key(file)) ?? new Uint8Array();
    assert.equal(previous.length, offset);
    const next = new Uint8Array(previous.length + data.length);
    next.set(previous);
    next.set(data, previous.length);
    this.files.set(this.key(file), next);
  }
  async remove(file: LocalFile): Promise<void> {
    this.files.delete(this.key(file));
  }
  async flush(): Promise<void> {}
  async publish(from: LocalFile, to: LocalFile, replace: boolean): Promise<void> {
    const data = this.files.get(this.key(from));
    if (!data) throw new Error("临时文件不存在");
    if (!replace && this.files.has(this.key(to))) throw new Error("目标文件已存在");
    this.files.set(this.key(to), data);
    this.files.delete(this.key(from));
  }
}

interface Remote {
  name: string;
  data: Uint8Array;
  crc32?: string;
  sha1?: string;
}

async function until(condition: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const queues: DownloadQueue[] = [];

function setup() {
  const storage = new MemoryStorage();
  const remote = new Map<string, Remote>();
  const requests: Array<{ id: string; range: string | undefined }> = [];
  const registrations: string[] = [];
  let saved: string | null = null;
  const control = {
    hold: false,
    concurrency: 2,
    directory: "D:/roms",
    ignoreRange: false,
    corrupt: false,
    failures: 0,
    active: 0,
    maxActive: 0,
    server: "http://server",
  };

  function add(id: string, data = bytes(1200), name = `${id}.nes`): Remote {
    const item = { name, data };
    remote.set(id, item);
    return item;
  }

  function create(): DownloadQueue {
    const queue = new DownloadQueue({
      storage,
      persistence: {
        async load() {
          return saved;
        },
        async save(data) {
          saved = data;
        },
      },
      api: {
        async register(_server, id) {
          registrations.push(id);
          return { id: `task-${id}` };
        },
        async checksums(_server, id) {
          const item = remote.get(id);
          if (!item) throw new DownloadError("找不到 ROM", "http", 404);
          const hash = sum(item.data);
          return {
            fileName: item.name,
            size: item.data.length,
            crc32: item.crc32 ?? hash.crc32,
            sha1: item.sha1 ?? hash.sha1,
          };
        },
        async content(_server, id, headers, signal) {
          const item = remote.get(id)!;
          requests.push({ id, range: headers.Range });
          if (control.failures > 0) {
            control.failures--;
            throw new DownloadError("网络中断", "network");
          }
          const start =
            headers.Range && !control.ignoreRange
              ? Number(/bytes=(\d+)-/.exec(headers.Range)![1])
              : 0;
          let data = item.data.slice(start);
          if (control.corrupt) {
            data = data.slice();
            if (data.length) data[data.length - 1] = data[data.length - 1]! ^ 0xff;
          }
          const responseHeaders: Record<string, string> = {};
          if (start > 0) {
            responseHeaders["Content-Range"] = `bytes ${start}-${item.data.length - 1}/${item.data.length}`;
          }
          control.active++;
          control.maxActive = Math.max(control.maxActive, control.active);
          let finished = false;
          const finish = () => {
            if (!finished) {
              finished = true;
              control.active--;
            }
          };
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const split = Math.max(1, Math.floor(data.length / 2));
              if (data.length) controller.enqueue(data.slice(0, split));
              const complete = () => {
                if (finished) return;
                if (data.length > split) controller.enqueue(data.slice(split));
                finish();
                controller.close();
              };
              if (!control.hold) {
                complete();
                return;
              }
              const timer = setInterval(() => {
                if (!control.hold) {
                  clearInterval(timer);
                  complete();
                }
              }, 5);
              signal.addEventListener(
                "abort",
                () => {
                  clearInterval(timer);
                  if (!finished) {
                    finish();
                    controller.error(new DOMException("aborted", "AbortError"));
                  }
                },
                { once: true },
              );
            },
            cancel() {
              finish();
            },
          });
          return new Response(stream, {
            status: start > 0 ? 206 : 200,
            headers: responseHeaders,
          });
        },
        async registerLink(_server, releaseId) {
          return { id: `link-${releaseId}`, link: { url: "https://example.com/file", password: "1234" } };
        },
      },
      server: () => control.server,
      directory: () => control.directory,
      tempDirectory: () => "",
      concurrency: () => control.concurrency,
      enabled: () => true,
      retryDelay: () => 10,
    });
    queues.push(queue);
    return queue;
  }

  async function enqueue(queue: DownloadQueue, id: string) {
    const item = remote.get(id)!;
    const hash = sum(item.data);
    return queue.enqueue({
      romId: id,
      fileName: item.name,
      size: item.data.length,
      crc32: hash.crc32,
      sha1: hash.sha1,
    });
  }

  return {
    storage,
    remote,
    requests,
    registrations,
    control,
    add,
    create,
    enqueue,
    saved: () => saved,
    setSaved: (value: string) => {
      saved = value;
    },
  };
}

async function status(task: DownloadRecord, expected: DownloadRecord["status"]): Promise<void> {
  try {
    await until(() => task.status === expected);
  } catch {
    assert.equal(task.status, expected, task.error ?? "");
  }
}

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.dispose()));
});

describe("download checksums", () => {
  it("matches standard CRC32 and SHA-1 for incremental data", () => {
    for (const length of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const data = bytes(length);
      const hash = new Checksum();
      for (let i = 0; i < data.length; i += 7) hash.update(data.subarray(i, i + 7));
      assert.equal(hash.digest().sha1, createHash("sha1").update(data).digest("hex"));
    }
    assert.equal(sum(new TextEncoder().encode("123456789")).crc32, "cbf43926");
  });

  it("sanitizes unsafe file names", () => {
    assert.equal(safeFileName("../game.nes"), ".._game.nes");
    assert.equal(safeFileName("CON.nes"), "_CON.nes");
    assert.equal(safeFileName(".."), "download.bin");
  });
});

describe("download queue", () => {
  it("deduplicates concurrent requests and limits concurrency", async () => {
    const env = setup();
    env.control.hold = true;
    for (let i = 0; i < 4; i++) env.add(`r${i}`, bytes(1000, i + 1));
    const queue = env.create();
    await queue.init();
    const results = await Promise.all([env.enqueue(queue, "r0"), env.enqueue(queue, "r0")]);
    assert.equal(results.filter((result) => result.duplicate).length, 1);
    await Promise.all([1, 2, 3].map((i) => env.enqueue(queue, `r${i}`)));
    await until(() => env.requests.length === 2);
    assert.equal(queue.state.tasks.length, 4);
    assert.equal(queue.state.tasks.filter((task) => task.status === "queued").length, 2);
    env.control.concurrency = 3;
    queue.settingsChanged();
    await until(() => env.requests.length === 3);
    env.control.hold = false;
    await until(() => queue.state.tasks.every((task) => task.status === "completed"));
    assert.equal(env.control.maxActive, 3);
    assert.equal(env.registrations.length, 4);
  });

  it("pauses and resumes with a range request", async () => {
    const env = setup();
    env.control.hold = true;
    const item = env.add("r1");
    const queue = env.create();
    const { task } = await env.enqueue(queue, "r1");
    await until(() => env.requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await queue.pause(task.id);
    assert.equal(task.status, "paused");
    assert.equal(task.downloaded, 600);
    env.control.hold = false;
    await queue.resume(task.id);
    await status(task, "completed");
    assert.equal(env.requests[1]!.range, "bytes=600-");
    assert.deepEqual(env.storage.files.get("D:/roms/r1.nes"), item.data);
  });

  it("restarts from zero when the server ignores Range", async () => {
    const env = setup();
    env.control.hold = true;
    const item = env.add("r1");
    const queue = env.create();
    const { task } = await env.enqueue(queue, "r1");
    await until(() => env.requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await queue.pause(task.id);
    env.control.hold = false;
    env.control.ignoreRange = true;
    await queue.resume(task.id);
    await status(task, "completed");
    assert.deepEqual(env.storage.files.get("D:/roms/r1.nes"), item.data);
  });

  it("retries network failures and allows manual retry", async () => {
    const env = setup();
    env.add("r1");
    env.control.failures = 2;
    const queue = env.create();
    const { task } = await env.enqueue(queue, "r1");
    await status(task, "completed");
    assert.equal(env.requests.length, 3);

    env.add("r2", bytes(800, 9));
    env.control.failures = 10;
    const second = (await env.enqueue(queue, "r2")).task;
    await status(second, "failed");
    assert.equal(second.retries, 3);
    env.control.failures = 0;
    await queue.retry(second.id);
    await status(second, "completed");
  });

  it("marks either checksum mismatch and redownloads from the beginning", async () => {
    const env = setup();
    const first = env.add("r1");
    first.crc32 = "00000000";
    const second = env.add("r2", bytes(900, 4));
    second.sha1 = "0".repeat(40);
    const queue = env.create();
    const a = (await queue.enqueue({ romId: "r1", fileName: first.name, size: first.data.length })).task;
    const b = (await queue.enqueue({ romId: "r2", fileName: second.name, size: second.data.length })).task;
    await status(a, "verification-failed");
    await status(b, "verification-failed");
    assert.match(a.error ?? "", /CRC32/);
    assert.match(b.error ?? "", /SHA-1/);
    assert.equal(env.storage.files.has("D:/roms/r1.nes"), false);

    delete first.crc32;
    await queue.redownload(a.id);
    await status(a, "completed");
    assert.equal(env.requests.at(-1)!.range, undefined);

    env.storage.files.set("D:/roms/r1.nes", bytes(first.data.length, 99));
    await queue.verify(a.id);
    await status(a, "verification-failed");
    await queue.redownload(a.id);
    await status(a, "completed");
    assert.deepEqual(env.storage.files.get("D:/roms/r1.nes"), first.data);
  });

  it("reuses existing local files and preserves different files with the same name", async () => {
    const env = setup();
    const first = env.add("r1", bytes(1000, 1), "same.nes");
    env.storage.files.set("D:/roms/existing.nes", first.data.slice());
    const queue = env.create();
    const a = (await env.enqueue(queue, "r1")).task;
    await status(a, "completed");
    assert.equal(a.reused, true);
    assert.equal(env.requests.length, 0);

    env.add("r2", bytes(1000, 2), "existing.nes");
    const b = (await env.enqueue(queue, "r2")).task;
    await status(b, "completed");
    assert.equal(b.localFile?.name, "existing (1).nes");
    assert.deepEqual(env.storage.files.get("D:/roms/existing.nes"), first.data);

    env.add("r3", first.data.slice(), "third.nes");
    env.add("r4", bytes(700, 7));
    const c = (await env.enqueue(queue, "r3")).task;
    await status(c, "completed");
    assert.equal(c.reused, true);
    assert.equal(env.requests.length, 1);
  });

  it("writes unfinished downloads to the temporary directory", async () => {
    const env = setup();
    env.control.directory = "D:/roms";
    const queue = env.create();
    (queue as unknown as { deps: { tempDirectory: () => string } }).deps.tempDirectory = () => "D:/temp";
    const written = new Set<string>();
    const write = env.storage.write.bind(env.storage);
    env.storage.write = async (file, offset, data) => {
      written.add(file.directory);
      await write(file, offset, data);
    };
    const item = env.add("temp");
    const { task } = await env.enqueue(queue, "temp");
    await status(task, "completed");
    assert.equal(written.has("D:/temp"), true);
    assert.equal(written.has("D:/roms"), false);
    assert.equal(env.storage.files.get("D:/roms/" + item.name)?.length, item.data.length);
  });

  it("does not transfer when the directory is not writable", async () => {
    const env = setup();
    env.add("r1");
    env.storage.blocked.add("D:/roms");
    const queue = env.create();
    const { task } = await env.enqueue(queue, "r1");
    await until(() => Object.keys(queue.state.directoryErrors).length > 0);
    assert.equal(task.status, "queued");
    assert.equal(env.requests.length, 0);
    env.storage.blocked.clear();
    await queue.recheck();
    await status(task, "completed");
  });

  it("restores interrupted and paused downloads after restart", async () => {
    const env = setup();
    env.control.hold = true;
    env.add("r1", bytes(1200, 1));
    env.add("r2", bytes(1200, 2));
    const queue = env.create();
    const a = (await env.enqueue(queue, "r1")).task;
    const b = (await env.enqueue(queue, "r2")).task;
    await until(() => env.requests.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await queue.pause(b.id);
    await queue.flush();
    const snapshot = env.saved()!;
    await queue.dispose();
    env.setSaved(snapshot);

    env.control.hold = false;
    const restored = env.create();
    await restored.init();
    const restoredA = restored.state.tasks.find((task) => task.id === a.id)!;
    const restoredB = restored.state.tasks.find((task) => task.id === b.id)!;
    await status(restoredA, "completed");
    assert.equal(restoredB.status, "paused");
    assert.equal(env.requests.find((request, index) => index >= 2 && request.id === "r1")?.range, "bytes=600-");

    await restored.clear();
    assert.equal(restored.state.tasks.length, 0);
    assert.equal(env.storage.files.has("D:/roms/r1.nes"), true);
    assert.equal([...env.storage.files.keys()].some((key) => key.endsWith(".part")), false);
  });

  it("handles empty files and link-only releases", async () => {
    const env = setup();
    env.add("empty", new Uint8Array());
    const queue = env.create();
    const { task } = await env.enqueue(queue, "empty");
    await status(task, "completed");
    const link = {
      releaseId: "release",
      releaseTitle: "整包",
      gameId: "game",
      gameTitle: "游戏",
    };
    assert.equal((await queue.enqueueLink(link)).duplicate, false);
    assert.equal((await queue.enqueueLink(link)).duplicate, true);
    assert.equal(queue.state.tasks[1]!.status, "link-only");
  });
});

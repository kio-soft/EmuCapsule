import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { parseRange } from "../../common/file-response";
import { pagination } from "../../common/validation";
import { selectCover } from "../game/cover";
import { LocalStorageService } from "./local-storage.service";

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

describe("local storage", () => {
  it("writes, deduplicates, reads ranges and deletes objects", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    try {
      const storage = new LocalStorageService(root);
      const first = await storage.write(Buffer.from("123456789"), "roms");
      assert.equal(first.crc32, "cbf43926");
      assert.equal(first.md5, "25f9e794323b453885f5181f1b624d0b");
      assert.equal(first.sha1, "f7c3bc1d808e04732adf679965ccc34ca7ae3441");
      assert.equal(first.deduplicated, false);

      const second = await storage.write(Buffer.from("123456789"), "roms");
      assert.equal(second.deduplicated, true);
      assert.equal(second.storageKey, first.storageKey);

      const media = await storage.write(Buffer.from("123456789"), "media");
      assert.notEqual(media.storageKey, first.storageKey);
      assert.equal(await storage.size(first.storageKey), 9);
      assert.equal(
        (await collect(await storage.read(first.storageKey, { start: 2, end: 4 }))).toString(),
        "345",
      );

      await storage.delete(first.storageKey);
      assert.equal(await storage.exists(first.storageKey), false);
      assert.equal(await storage.exists(media.storageKey), true);
      await assert.rejects(() => storage.read("../outside"));
      await storage.check();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("range requests", () => {
  it("parses bounded, open and suffix ranges", () => {
    assert.deepEqual(parseRange(undefined, 10), { kind: "full" });
    assert.deepEqual(parseRange("bytes=1-3", 10), {
      kind: "partial",
      range: { start: 1, end: 3 },
    });
    assert.deepEqual(parseRange("bytes=7-", 10), {
      kind: "partial",
      range: { start: 7, end: 9 },
    });
    assert.deepEqual(parseRange("bytes=-2", 10), {
      kind: "partial",
      range: { start: 8, end: 9 },
    });
    assert.deepEqual(parseRange("bytes=10-", 10), { kind: "unsatisfiable" });
    assert.deepEqual(parseRange("bytes=3-1", 10), { kind: "unsatisfiable" });
    assert.deepEqual(parseRange("bytes=0-0", 0), { kind: "unsatisfiable" });
  });
});

describe("pagination", () => {
  it("uses defaults and rejects invalid values", () => {
    assert.deepEqual(pagination({}), { page: 1, pageSize: 20, skip: 0, take: 20 });
    assert.equal(pagination({ page: "3", pageSize: "10" }).skip, 20);
    for (const query of [
      { page: "0" },
      { page: "-1" },
      { page: "abc" },
      { pageSize: "101" },
      { pageSize: ["1", "2"] },
    ]) {
      assert.throws(() => pagination(query));
    }
  });
});

describe("cover selection", () => {
  it("prefers the requested region and uploaded covers", () => {
    const createdAt = new Date(0);
    const covers = [
      { id: "a", region: "jp", source: "upload", createdAt },
      { id: "b", region: "cn", source: "igdb", createdAt },
      { id: "c", region: "cn", source: "upload", createdAt },
      { id: "d", region: "world", source: "upload", createdAt },
    ];
    assert.equal(selectCover(covers), "c");
    assert.equal(selectCover(covers, "us"), "d");
    assert.equal(selectCover([]), null);
  });
});

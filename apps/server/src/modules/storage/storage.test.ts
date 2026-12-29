import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { parseRange } from "../../common/file-response";
import { pagination } from "../../common/validation";
import { selectCover } from "../game/cover";
import {
  LocalStorageService,
  ROM_CLOUD_LINKS,
  ROM_FILE_NAMES,
  ROM_MANIFEST,
} from "./local-storage.service";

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

      const next = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-library-"));
      await fs.rm(next, { recursive: true, force: true });
      await storage.relocateLibrary(next);
      assert.equal(storage.libraryDirectory(), path.resolve(next));
      assert.equal(await storage.exists(media.storageKey), true);
      await storage.relocateLibrary(root);
      await fs.rm(next, { recursive: true, force: true });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("stores ROMs under their MD5 inside an MD5 directory with a checksum manifest", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    try {
      const storage = new LocalStorageService(root);
      const name = "测试游戏 (Japan) [Hard].nes";
      const first = await storage.write(Buffer.from("123456789"), "roms", name);
      assert.equal(first.storageKey, `roms/25/${first.md5}/${first.md5}.nes`);
      const directory = path.join(root, "roms", "25", first.md5);
      const manifest = JSON.parse(await fs.readFile(path.join(directory, ROM_MANIFEST), "utf8"));
      assert.deepEqual(manifest, {
        crc32: first.crc32,
        md5: first.md5,
        sha1: first.sha1,
        size: 9,
      });

      const second = await storage.write(Buffer.from("123456789"), "roms", "other.nes");
      assert.equal(second.deduplicated, true);
      assert.equal(second.storageKey, first.storageKey);
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.join(directory, ROM_MANIFEST), "utf8")),
        manifest,
      );
      await storage.write(Buffer.from("123456789"), "roms", name);
      const namesFile = path.join(directory, ROM_FILE_NAMES);
      assert.equal(await fs.readFile(namesFile, "utf8"), `${name}\nother.nes\n`);
      assert.deepEqual(await storage.readRomFileNames(first.storageKey), [name, "other.nes"]);
      await storage.removeRomFileName(first.storageKey, "other.nes");
      assert.equal(await fs.readFile(namesFile, "utf8"), `${name}\n`);

      await fs.rm(namesFile);
      await fs.writeFile(
        path.join(directory, ROM_MANIFEST),
        JSON.stringify({ fileName: "old.nes", ...manifest }),
      );
      await storage.recordRomFileNames(first.storageKey, [name]);
      assert.equal(await fs.readFile(namesFile, "utf8"), `old.nes\n${name}\n`);
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.join(directory, ROM_MANIFEST), "utf8")),
        manifest,
      );
      assert.equal((await collect(await storage.read(first.storageKey))).toString(), "123456789");
      await assert.rejects(() => storage.read(`roms/f7/${first.sha1}/..`));

      await fs.writeFile(
        path.join(directory, ROM_MANIFEST),
        JSON.stringify({ ...manifest, sha1: "0".repeat(40) }),
      );
      await assert.rejects(() => storage.write(Buffer.from("123456789"), "roms", name));

      const cloudLinks = [
        {
          provider: "ctfile",
          url: "https://url01.ctfile.com/f/example",
          password: "abcd",
          isPrimary: true,
          note: "含说明书",
        },
      ];
      await storage.writeRomCloudLinks(first.storageKey, cloudLinks);
      assert.deepEqual(await storage.readRomCloudLinks(first.storageKey), cloudLinks);
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.join(directory, ROM_CLOUD_LINKS), "utf8")),
        cloudLinks,
      );
      assert.equal((await collect(await storage.read(first.storageKey))).toString(), "123456789");

      await storage.delete(first.storageKey);
      await assert.rejects(() => fs.stat(directory));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("migrates legacy SHA-1 named ROM files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    try {
      const storage = new LocalStorageService(root);
      const sha1 = "f7c3bc1d808e04732adf679965ccc34ca7ae3441";
      const md5 = "25f9e794323b453885f5181f1b624d0b";
      const legacy = `roms/f7/${sha1}`;
      const expected = `roms/25/${md5}/${md5}.nes`;
      for (const key of [
        legacy,
        `${legacy}/${sha1}`,
        `${legacy}/游戏 (Japan).nes`,
        `roms/25/${md5}/${md5}`,
      ]) {
        const sums = await storage.writeAt(key, Buffer.from("123456789"));
        if (key.startsWith(`${legacy}/`)) {
          await fs.writeFile(path.join(root, legacy, ROM_MANIFEST), "{}");
        }
        const next = await storage.migrateLegacyRom(key, "game.nes", key === legacy ? {} : sums);
        assert.equal(next, expected);
        assert.equal(await storage.migrateLegacyRom(key, "game.nes", {}), expected);
        const directory = path.join(root, "roms", "25", md5);
        const manifest = JSON.parse(await fs.readFile(path.join(directory, ROM_MANIFEST), "utf8"));
        assert.equal(manifest.fileName, undefined);
        assert.equal(await fs.readFile(path.join(directory, ROM_FILE_NAMES), "utf8"), "game.nes\n");
        assert.equal(manifest.crc32, "cbf43926");
        assert.equal(manifest.sha1, sha1);
        assert.equal(await storage.size(expected), 9);
        assert.deepEqual(await fs.readdir(path.join(root, "roms")), ["25"]);
        await storage.delete(expected);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("lists ROM files and ignores directories that only keep metadata", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    try {
      const storage = new LocalStorageService(root);
      const stored = await storage.write(Buffer.from("123456789"), "roms", "game.nes");
      assert.deepEqual(await storage.listRomFiles(), [stored.storageKey]);
      await fs.rm(path.join(root, stored.storageKey));
      assert.equal(await storage.exists(stored.storageKey), false);
      assert.deepEqual(await storage.listRomFiles(), []);
      assert.equal(
        await fs
          .stat(path.join(root, "roms", stored.md5.slice(0, 2), stored.md5, ROM_MANIFEST))
          .then((stat) => stat.isFile()),
        true,
      );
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

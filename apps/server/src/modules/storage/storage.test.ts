import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { crc32 } from "node:zlib";
import { describe, it } from "node:test";
import { parseRange } from "../../common/file-response";
import { pagination } from "../../common/validation";
import { selectCover } from "../game/cover";
import {
  LocalStorageService,
  ROM_CATALOG,
  ROM_CLOUD_LINKS,
  ROM_FILE_NAMES,
  ROM_MANIFEST,
  ROM_PATHS,
} from "./local-storage.service";
import { romStorageKey } from "./storage.service";

function storedZip(fileName: string, content: Buffer): Buffer {
  const name = Buffer.from(fileName, "utf8");
  const crc = crc32(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);

  const end = Buffer.alloc(22);
  const centralSize = central.length + name.length;
  const centralOffset = local.length + name.length + content.length;
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([local, name, content, central, name, end]);
}

async function readCatalog(root: string): Promise<Record<string, {
  crc32: string;
  md5: string;
  sha1: string;
  size: number;
  fileNames: string[];
  cloudLinks: unknown[];
}>> {
  return JSON.parse(await fs.readFile(path.join(root, ROM_CATALOG), "utf8"));
}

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

  it("stores ROMs under their MD5 and records checksums in the library catalog", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    try {
      const storage = new LocalStorageService(root);
      const name = "测试游戏 (Japan) [Hard].nes";
      const first = await storage.write(Buffer.from("123456789"), "roms", name);
      assert.equal(first.storageKey, `roms/25/${first.md5}/${first.md5}.nes`);
      const directory = path.join(root, "roms", "25", first.md5);
      assert.deepEqual(await fs.readdir(directory), [`${first.md5}.nes`]);
      let catalog = await readCatalog(root);
      assert.deepEqual(catalog[first.md5], {
        crc32: first.crc32,
        md5: first.md5,
        sha1: first.sha1,
        size: 9,
        fileNames: [name],
        cloudLinks: [],
      });

      const second = await storage.write(Buffer.from("123456789"), "roms", "other.nes");
      assert.equal(second.deduplicated, true);
      assert.equal(second.storageKey, first.storageKey);
      await storage.write(Buffer.from("123456789"), "roms", name);
      catalog = await readCatalog(root);
      assert.deepEqual(catalog[first.md5]?.fileNames, [name, "other.nes"]);
      assert.deepEqual(await storage.readRomFileNames(first.storageKey), [name, "other.nes"]);
      await storage.removeRomFileName(first.storageKey, "other.nes");
      catalog = await readCatalog(root);
      assert.deepEqual(catalog[first.md5]?.fileNames, [name]);

      await storage.recordRomFileNames(first.storageKey, [name, "old.nes"]);
      catalog = await readCatalog(root);
      assert.deepEqual(catalog[first.md5]?.fileNames, [name, "old.nes"]);
      assert.equal((await collect(await storage.read(first.storageKey))).toString(), "123456789");
      await assert.rejects(() => storage.read(`roms/f7/${first.sha1}/..`));

      catalog[first.md5] = { ...catalog[first.md5]!, sha1: "0".repeat(40) };
      await fs.writeFile(path.join(root, ROM_CATALOG), `${JSON.stringify(catalog, null, 2)}\n`);
      const conflicted = new LocalStorageService(root);
      await assert.rejects(() => conflicted.write(Buffer.from("123456789"), "roms", name));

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
      catalog = await readCatalog(root);
      assert.deepEqual(catalog[first.md5]?.cloudLinks, cloudLinks);
      assert.equal((await collect(await storage.read(first.storageKey))).toString(), "123456789");

      await storage.delete(first.storageKey);
      await assert.rejects(() => fs.stat(directory));
      catalog = await readCatalog(root);
      assert.equal(catalog[first.md5], undefined);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("collects per-ROM sidecar files into the library catalog", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    try {
      const storage = new LocalStorageService(root);
      const stored = await storage.write(Buffer.from("123456789"), "roms", "game.nes");
      const directory = path.join(root, "roms", stored.md5.slice(0, 2), stored.md5);
      await fs.rm(path.join(root, ROM_CATALOG));
      await fs.writeFile(
        path.join(directory, ROM_MANIFEST),
        `${JSON.stringify({ crc32: stored.crc32, md5: stored.md5, sha1: stored.sha1, size: 9 }, null, 2)}\n`,
      );
      await fs.writeFile(path.join(directory, ROM_FILE_NAMES), "game.nes\nother.nes\n");
      await fs.writeFile(
        path.join(directory, ROM_CLOUD_LINKS),
        `${JSON.stringify([{ provider: "baidu", url: "https://pan.baidu.com/s/example", password: null, isPrimary: true, note: null }], null, 2)}\n`,
      );

      const migrated = new LocalStorageService(root);
      assert.equal(await migrated.migrateRomCatalog(), 1);
      assert.deepEqual(await fs.readdir(directory), [`${stored.md5}.nes`]);
      const catalog = await readCatalog(root);
      assert.deepEqual(catalog[stored.md5], {
        crc32: stored.crc32,
        md5: stored.md5,
        sha1: stored.sha1,
        size: 9,
        fileNames: ["game.nes", "other.nes"],
        cloudLinks: [
          {
            provider: "baidu",
            url: "https://pan.baidu.com/s/example",
            password: null,
            isPrimary: true,
            note: null,
          },
        ],
      });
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
        const catalog = await readCatalog(root);
        assert.deepEqual(catalog[md5]?.fileNames, ["game.nes"]);
        assert.equal(catalog[md5]?.crc32, "cbf43926");
        assert.equal(catalog[md5]?.sha1, sha1);
        assert.deepEqual(await fs.readdir(directory), [`${md5}.nes`]);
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
      const catalog = await readCatalog(root);
      assert.equal(catalog[stored.md5]?.md5, stored.md5);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("records scanned ROM paths and updates roms.json by MD5 without a warehouse copy", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    const scan = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-scan-"));
    try {
      const storage = new LocalStorageService(root);
      const stored = await storage.write(Buffer.from("123456789"), "roms", "game.nes");
      const loose = path.join(scan, "mario.nes");
      const archive = path.join(scan, "mario.zip");
      const gone = path.join(scan, "gone.nes");
      await fs.writeFile(loose, "123456789");
      await fs.writeFile(archive, "zip-bytes");
      await fs.writeFile(gone, "123456789");

      await storage.recordRomPaths([
        {
          md5: stored.md5,
          paths: [
            { path: archive, fileName: "mario.nes", archive: "zip" },
            { path: loose, fileName: "mario.nes" },
            { path: loose, fileName: "mario.nes" },
            { path: gone, fileName: "gone.nes" },
          ],
        },
      ]);
      const indexFile = path.join(root, ROM_PATHS);
      const byPath = (
        a: { path: string; fileName: string },
        b: { path: string; fileName: string },
      ) => a.path.localeCompare(b.path) || a.fileName.localeCompare(b.fileName);
      const index = JSON.parse(await fs.readFile(indexFile, "utf8")) as Record<string, unknown>;
      assert.deepEqual(
        index[stored.md5],
        [
          { path: gone, fileName: "gone.nes" },
          { path: loose, fileName: "mario.nes" },
          { path: archive, fileName: "mario.nes", archive: "zip" },
        ].sort(byPath),
      );
      assert.equal((await collect(await storage.read(stored.storageKey))).toString(), "123456789");

      await fs.rm(gone);
      await storage.recordRomPaths([{ md5: stored.md5, paths: [{ path: loose, fileName: "mario.nes" }] }]);
      assert.deepEqual(
        await storage.readRomPaths(stored.md5),
        [
          { path: loose, fileName: "mario.nes" },
          { path: archive, fileName: "mario.nes", archive: "zip" },
        ].sort(byPath),
      );

      const scannedMd5 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const checksums = {
        size: 9,
        crc32: "cbf43926",
        md5: scannedMd5,
        sha1: "f7c3bc1d808e04732adf679965ccc34ca7ae3441",
      };
      assert.equal(await storage.recordRomCatalogByMd5(scannedMd5, checksums, ["mario.nes"]), true);
      assert.equal(await fs.stat(path.join(root, "roms", "aa", scannedMd5)).catch(() => null), null);
      let catalog = await readCatalog(root);
      assert.deepEqual(catalog[scannedMd5], {
        crc32: checksums.crc32,
        md5: scannedMd5,
        sha1: checksums.sha1,
        size: 9,
        fileNames: ["mario.nes"],
        cloudLinks: [],
      });
      assert.equal(
        await storage.recordRomCatalogByMd5(scannedMd5, { ...checksums, sha1: "0".repeat(40) }, ["other.nes"]),
        false,
      );
      assert.equal(
        await storage.recordRomCatalogByMd5(scannedMd5, { ...checksums, size: 10 }, ["other.nes"]),
        false,
      );
      catalog = await readCatalog(root);
      assert.deepEqual(catalog[scannedMd5]?.fileNames, ["mario.nes"]);

      const scannedKey = romStorageKey(scannedMd5, "mario.nes");
      await storage.recordRomFileNames(scannedKey, ["mario.nes", "other.nes"], checksums);
      assert.deepEqual(await storage.readRomFileNamesByMd5(scannedMd5), ["mario.nes", "other.nes"]);
      const cloudLinks = [
        {
          provider: "ctfile",
          url: "https://url01.ctfile.com/f/scanned",
          password: null,
          isPrimary: true,
          note: null,
        },
      ];
      await storage.writeRomCloudLinks(scannedKey, cloudLinks);
      assert.deepEqual(await storage.readRomCloudLinksByMd5(scannedMd5), cloudLinks);
      await storage.writeRomCloudLinksByMd5(scannedMd5, cloudLinks);
      catalog = await readCatalog(root);
      assert.deepEqual(catalog[scannedMd5]?.cloudLinks, cloudLinks);

      const next = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-library-"));
      await fs.rm(next, { recursive: true, force: true });
      await storage.relocateLibrary(next);
      assert.equal(await fs.readFile(path.join(next, ROM_PATHS), "utf8").then((text) => text.includes(loose)), true);
      await storage.relocateLibrary(root);
      await fs.rm(next, { recursive: true, force: true });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(scan, { recursive: true, force: true });
    }
  });

  it("reads scanned ROM bytes from the original path or zip member", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-storage-"));
    const scan = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-scan-"));
    try {
      const storage = new LocalStorageService(root);
      const payload = Buffer.from("123456789");
      const loose = path.join(scan, "mario.nes");
      const archive = path.join(scan, "mario.zip");
      const missing = path.join(scan, "gone.nes");
      await fs.writeFile(loose, payload);
      await fs.writeFile(archive, storedZip("mario.nes", payload));
      const md5 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      await storage.recordRomPaths([
        {
          md5,
          paths: [
            { path: missing, fileName: "mario.nes" },
            { path: archive, fileName: "mario.nes", archive: "zip" },
            { path: loose, fileName: "mario.nes" },
          ],
        },
      ]);
      assert.equal(await storage.hasExistingRomPath(md5), true);
      const first = await storage.firstExistingRomPath(md5);
      assert.ok(first);
      assert.equal([archive, loose].includes(first.path), true);
      for (const record of [
        { path: loose, fileName: "mario.nes" },
        { path: archive, fileName: "mario.nes", archive: "zip" as const },
      ]) {
        const opened = await storage.openScannedRom(record);
        try {
          assert.equal(opened.size, payload.length);
          assert.equal((await collect(await opened.read())).toString(), "123456789");
          assert.equal((await collect(await opened.read({ start: 2, end: 4 }))).toString(), "345");
        } finally {
          await opened.dispose();
        }
      }
      await storage.removeRomPaths(md5);
      assert.equal(await storage.hasExistingRomPath(md5), false);
      assert.deepEqual(await storage.readRomPaths(md5), []);
      assert.equal(await fs.readFile(loose, "utf8"), "123456789");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(scan, { recursive: true, force: true });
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

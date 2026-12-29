import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { checksumFile, collectPayloadFiles, detectArchive } from "./archive";
import { parseCtfileShare } from "./ctfile-download";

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

describe("cloud link helpers", () => {
  it("parses ctfile share urls and extract codes", () => {
    assert.deepEqual(
      parseCtfileShare("https://url01.ctfile.com/f/123-456-abc?p=9988"),
      { id: "123-456-abc", passcode: "9988" },
    );
    assert.deepEqual(
      parseCtfileShare("https://url01.ctfile.com/f/token-id", "ab12"),
      { id: "token-id", passcode: "ab12" },
    );
    assert.equal(parseCtfileShare("https://pan.baidu.com/s/xyz"), null);
  });

  it("extracts a zip and hashes the inner file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-cloud-test-"));
    try {
      const zipPath = path.join(dir, "game.zip");
      const payload = Buffer.from("NES\x1a demo-rom");
      await fs.writeFile(zipPath, storedZip("Demo Game.nes", payload));
      assert.equal(detectArchive(await fs.readFile(zipPath), "game.zip"), "zip");
      const collected = await collectPayloadFiles(zipPath, "game.zip", dir, 1024 * 1024);
      assert.equal(collected.archive, true);
      assert.equal(collected.files.length, 1);
      assert.equal(collected.files[0]?.fileName, "Demo Game.nes");
      const sums = await checksumFile(collected.files[0]!.path, collected.files[0]!.fileName);
      const rawPath = path.join(dir, "raw.nes");
      await fs.writeFile(rawPath, payload);
      const expected = await checksumFile(rawPath, "raw.nes");
      assert.equal(sums.md5, expected.md5);
      assert.equal(sums.sha1, expected.sha1);
      assert.equal(sums.size, payload.length);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

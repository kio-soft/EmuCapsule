import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCatalog } from "./catalog-parser";

describe("game catalog parser", () => {
  it("keeps every row separate and preserves quoted names", () => {
    const csv =
      '\uFEFFName EN,Name CN\r\n"10-Yard Fight (USA, Europe)",十码大战\r\n' +
      "10-Yard Fight (Japan) (En) (Rev 1),十码大战\r\n" +
      "[BIOS] Game Genie (USA),\r\n" +
      '"Quote "" Game (Japan) (Beta)",引号\r\n' +
      "10-Yard Fight (Japan) (En) (Rev 1),十码大战\r\n";
    const games = parseCatalog(Buffer.from(csv));
    assert.equal(games.length, 5);
    assert.equal(games[0]!.title, "十码大战");
    assert.deepEqual(
      games.flatMap((g) =>
        g.entries.map((e) => [e.region, e.variantType, e.language, e.revision]),
      ).slice(0, 2),
      [
        ["us", "original", null, null],
        ["jp", "revision", "en", "Rev 1"],
      ],
    );
    assert.equal(games[2]!.title, "[BIOS] Game Genie");
    assert.equal(games[3]!.base, 'Quote " Game');
    assert.equal(games[3]!.entries[0]!.variantType, "demo");
    assert.equal(games[4]!.entries[0]!.occurrence, 1);
  });

  it("rejects malformed catalogs", () => {
    assert.throws(() => parseCatalog(Buffer.from("a,b\n1,2\n")), /表头/);
    assert.throws(() => parseCatalog(Buffer.from('Name EN,Name CN\n"abc,def')), /引号/);
    assert.throws(() => parseCatalog(Buffer.from("Name EN,Name CN\n,中文")), /缺少/);
    assert.throws(() => parseCatalog(Buffer.from("Name EN,Name CN\nA,B,C")), /列数/);
  });
});

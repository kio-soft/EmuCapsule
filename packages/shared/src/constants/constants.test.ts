import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countLinkOwners, countMediaOwners } from "./owner";
import { REGIONS } from "./region";
import {
  defaultRomExtensions,
  isArchiveExtension,
  matchesRomExtension,
  normalizeRomExtension,
} from "./rom-extension";
import { SCRAPE_SOURCES } from "./source";
import { VARIANT_TYPES } from "./variant-type";

describe("catalog constants", () => {
  it("keeps region and variant as separate vocabularies", () => {
    assert.ok(REGIONS.includes("world"));
    assert.ok(REGIONS.includes("jp"));
    assert.ok(REGIONS.includes("cn"));
    assert.ok(VARIANT_TYPES.includes("translation"));
    assert.ok(VARIANT_TYPES.includes("hack"));
    assert.equal(REGIONS.includes("hack" as never), false);
  });

  it("lists the five scrape sources", () => {
    assert.deepEqual(SCRAPE_SOURCES, [
      "screenscraper",
      "launchbox",
      "regvault",
      "hfsplay",
      "igdb",
    ]);
  });
});

describe("rom extensions", () => {
  it("normalizes common spellings and rejects invalid ones", () => {
    for (const value of ["nes", ".nes", ".NES", " *.Nes "]) {
      assert.equal(normalizeRomExtension(value), ".nes");
    }
    assert.equal(normalizeRomExtension("p8.png"), ".p8.png");
    for (const value of ["", ".", "*", "*.*", "a/b", "nes.", "..nes"]) {
      assert.equal(normalizeRomExtension(value), null);
    }
    assert.equal(isArchiveExtension(".zip"), true);
    assert.equal(isArchiveExtension(".nes"), false);
  });

  it("matches whole extensions regardless of case", () => {
    assert.equal(matchesRomExtension("Mario (USA).NES", [".nes"]), true);
    assert.equal(matchesRomExtension("Mario.sav", [".nes"]), false);
    assert.equal(matchesRomExtension("Mario.snes", [".nes"]), false);
    assert.equal(matchesRomExtension(".nes", [".nes"]), false);
  });

  it("offers defaults only for known platforms", () => {
    assert.ok(defaultRomExtensions("fc").includes(".nes"));
    assert.deepEqual(defaultRomExtensions("custom"), []);
    assert.deepEqual(defaultRomExtensions("constructor"), []);
  });
});

describe("owner counts", () => {
  it("counts a single media owner", () => {
    assert.equal(countMediaOwners({ gameId: "g1" }), 1);
    assert.equal(countMediaOwners({}), 0);
    assert.equal(countMediaOwners({ gameId: "g1", romId: "r1" }), 2);
  });

  it("counts a single cloud-link owner", () => {
    assert.equal(countLinkOwners({ romId: "rom" }), 1);
    assert.equal(countLinkOwners({ releaseId: "rel", romId: "rom" }), 2);
  });
});

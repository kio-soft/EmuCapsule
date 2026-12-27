import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countLinkOwners, countMediaOwners } from "./owner";
import { REGIONS } from "./region";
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

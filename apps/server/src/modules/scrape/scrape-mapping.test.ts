import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScrapeCandidate, ScrapeDetail } from "@emucapsule/shared";
import {
  assignMedia,
  chooseCandidate,
  fillGame,
  preferredText,
  type MappingContext,
} from "./scrape-mapping";

const context: MappingContext = {
  gameId: "g1",
  scope: "game",
  releases: [
    {
      id: "r-us",
      title: "Game",
      region: "us",
      variantType: "original",
      language: null,
      revision: null,
      userEditedFields: [],
      romIds: ["rom1"],
    },
  ],
  roms: [{ id: "rom1", crc32: null, md5: "abcd", sha1: null }],
};

function candidate(sourceId: string, title: string, platformCode = "fc"): ScrapeCandidate {
  return { source: "igdb", sourceId, title, platformCode, year: null, region: null, matchedBy: "title" };
}

describe("scrape mapping", () => {
  it("requires confirmation for ambiguous or fuzzy matches", () => {
    assert.equal(chooseCandidate([candidate("1", "Super Mario!")], ["super mario"], "fc").kind, "matched");
    assert.equal(
      chooseCandidate([candidate("1", "Mario"), candidate("2", "Mario")], ["Mario"], "fc").kind,
      "ambiguous",
    );
    assert.equal(chooseCandidate([candidate("1", "Mario 2")], ["Mario"], "fc").kind, "ambiguous");
    assert.equal(chooseCandidate([candidate("1", "Mario", "snes")], ["Mario"], "fc").kind, "none");
  });

  it("fills only empty, unlocked fields and prefers Chinese", () => {
    const detail: ScrapeDetail = {
      source: "igdb",
      sourceId: "1",
      titles: { en: "New" },
      descriptions: { en: "English", zh: "中文" },
      developer: "Developer",
      publisher: "Publisher",
      releaseYear: 1985,
      genres: [],
      regions: [],
      variants: [],
      rawPayload: {},
    };
    assert.deepEqual(
      fillGame(
        {
          title: "Existing",
          description: null,
          developer: null,
          publisher: "",
          releaseYear: null,
          userEditedFields: ["developer"],
        },
        detail,
      ),
      { description: "中文", publisher: "Publisher", releaseYear: 1985 },
    );
    assert.equal(preferredText({ ja: "日本語", en: "English" }), "English");
  });

  it("assigns media to game, release and ROM and deduplicates", () => {
    const result = assignMedia(
      [
        { mediaType: "cover", region: null, url: "https://example.com/1", originalType: "a" },
        { mediaType: "cover", region: null, url: "https://example.com/2", originalType: "b" },
        { mediaType: "cover", region: "us", url: "https://example.com/3", originalType: "a" },
        { mediaType: "cover", region: "jp", url: "https://example.com/4", originalType: "a" },
        { mediaType: "cartridge", region: null, url: "https://example.com/5", originalType: "a", romChecksum: "abcd" },
      ],
      context,
      "screenscraper",
    );
    assert.equal(result.assigned.length, 3);
    assert.equal(result.assigned[0]?.owner.gameId, "g1");
    assert.equal(result.assigned[0]?.url, "https://example.com/1");
    assert.equal(result.assigned[1]?.owner.releaseId, "r-us");
    assert.equal(result.assigned[2]?.owner.romId, "rom1");
    assert.deepEqual(result.missingReleases, ["jp"]);
  });
});

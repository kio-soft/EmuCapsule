import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudLink, RomSummary } from "./api/types";
import { fetchUnattachedPage, type UnattachedGroupData, type UnattachedSource } from "./unattached-roms";

function rom(id: string, fileNames?: string[]): RomSummary {
  return { id, fileName: `${id}.nes`, fileNames, size: 1, sha1: null };
}

function link(id: string, romId: string, url = `https://example.com/${id}`): CloudLink {
  return { id, romId, url, provider: "baidu", password: null, isPrimary: false, note: null, releaseId: null };
}

function source(groups: UnattachedGroupData[], links: CloudLink[] = []) {
  const groupCalls: Array<Record<string, string | number>> = [];
  const linkCalls: Array<Record<string, string | number>> = [];
  const api: UnattachedSource = {
    groups: async (params) => {
      groupCalls.push(params);
      const page = Number(params.page);
      const pageSize = Number(params.pageSize);
      return {
        data: groups.slice((page - 1) * pageSize, page * pageSize),
        meta: { page, pageSize, total: groups.length },
      };
    },
    links: async (params) => {
      linkCalls.push(params);
      const ids = String(params.ownerIds).split(",");
      return links.filter((item) => ids.includes(item.romId!));
    },
  };
  return { api, groupCalls, linkCalls };
}

const many = (count: number): UnattachedGroupData[] =>
  Array.from({ length: count }, (_, i) => ({ key: `g${i}`, roms: [rom(`r${i}`)] }));

describe("unattached roms", () => {
  it("loads one page and fetches its links in one request", async () => {
    const { api, groupCalls, linkCalls } = source(many(3000), [link("l1", "r21"), link("l2", "r0")]);
    const result = await fetchUnattachedPage(api, { q: "", page: 2, pageSize: 20 });
    assert.deepEqual(groupCalls, [{ page: 2, pageSize: 20 }]);
    assert.equal(linkCalls.length, 1);
    assert.equal(linkCalls[0]!.ownerType, "rom");
    assert.equal(String(linkCalls[0]!.ownerIds).split(",").length, 20);
    assert.equal(result.total, 3000);
    assert.deepEqual(result.groups[1]!.links.map((item) => item.id), ["l1"]);
  });

  it("merges names and links of duplicate records", async () => {
    const { api } = source(
      [{ key: "g", roms: [rom("a", ["a.nes", "alias.nes"]), rom("b")] }],
      [link("l1", "a", "https://same"), link("l2", "b", "https://same"), link("l3", "b")],
    );
    const result = await fetchUnattachedPage(api, { q: "", page: 1, pageSize: 20 });
    assert.deepEqual(result.groups[0]!.fileNames, ["a.nes", "alias.nes", "b.nes"]);
    assert.deepEqual(result.groups[0]!.links.map((item) => item.id), ["l1", "l3"]);
    assert.equal(result.linksByRom.get("b")!.length, 2);
  });

  it("splits large id lists into batches of 100", async () => {
    const groups = many(100).map((group, i) => ({ ...group, roms: [...group.roms, rom(`d${i}`)] }));
    const { api, linkCalls } = source(groups);
    await fetchUnattachedPage(api, { q: "", page: 1, pageSize: 100 });
    assert.equal(linkCalls.length, 2);
  });

  it("falls back to the last page and skips links when empty", async () => {
    const some = source(many(20));
    const result = await fetchUnattachedPage(some.api, { q: "r", page: 3, pageSize: 10 });
    assert.equal(result.page, 2);
    assert.deepEqual(some.groupCalls[1], { q: "r", page: 2, pageSize: 10 });

    const none = source([]);
    const empty = await fetchUnattachedPage(none.api, { q: "", page: 2, pageSize: 10 });
    assert.equal(empty.page, 1);
    assert.equal(none.linkCalls.length, 0);
  });
});

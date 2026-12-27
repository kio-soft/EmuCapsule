import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ScrapeAdapter, ScrapeSourceId } from "@emucapsule/shared";
import {
  normalizeTitle,
  parseRetryAfter,
  RateLimiter,
  Redactor,
  ScrapeError,
  type HttpContext,
} from "./common";
import { HfsPlayAdapter } from "./hfsplay.adapter";
import { IgdbAdapter } from "./igdb.adapter";
import {
  LaunchBoxAdapter,
  parseLaunchBoxArchive,
  type LaunchBoxRecord,
  type LaunchBoxStore,
} from "./launchbox.adapter";
import { RegVaultAdapter } from "./regvault.adapter";
import { ScreenScraperAdapter } from "./screenscraper.adapter";

interface Call {
  url: URL;
  init: RequestInit;
}

type Handler = (call: Call) => Response | unknown | Promise<Response | unknown>;

function mock(source: ScrapeSourceId, handler: Handler, secrets: string[] = []): {
  http: HttpContext;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    http: {
      limiter: new RateLimiter(source, { concurrency: 1, intervalMs: 0 }),
      redactor: new Redactor(secrets),
      timeoutMs: 5000,
      fetch: async (input, init) => {
        const call = { url: new URL(input.toString()), init: init ?? {} };
        calls.push(call);
        const result = await handler(call);
        return result instanceof Response ? result : Response.json(result);
      },
    },
  };
}

const ssConfig = {
  devId: "dev-id",
  devPassword: "dev-secret",
  softname: "emucapsule",
  user: "ss-user",
  password: "ss-secret",
};

const ssGame = {
  id: "123",
  noms: [
    { region: "us", text: "Super Mario Bros." },
    { region: "cn", text: "超级马力欧兄弟" },
  ],
  systeme: { id: "3" },
  synopsis: [
    { langue: "en", text: "A platform game." },
    { langue: "zh", text: "平台游戏。" },
  ],
  developpeur: { text: "Nintendo" },
  editeur: { text: "Nintendo" },
  dates: [{ region: "jp", text: "1985-09-13" }],
  genres: [{ noms: [{ langue: "en", text: "Platform" }] }],
  roms: [
    {
      romid: "9",
      romfilename: "mario.nes",
      rommd5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      regions: ["jp"],
      languages: ["ja"],
    },
  ],
  medias: [
    {
      type: "box-3D",
      region: "jp",
      url: "https://api.screenscraper.fr/api2/mediaJeu.php?media=3d&devid=dev-id&devpassword=dev-secret",
    },
    {
      type: "box-2D",
      region: "jp",
      url: "https://api.screenscraper.fr/api2/mediaJeu.php?media=2d&devid=dev-id&devpassword=dev-secret&ssid=ss-user&sspassword=ss-secret",
    },
    {
      type: "ss",
      region: "ss",
      url: "https://api.screenscraper.fr/api2/mediaJeu.php?media=ss",
    },
    {
      type: "support-2D",
      parent: "rom",
      romid: "9",
      url: "https://api.screenscraper.fr/api2/mediaJeu.php?media=cart",
    },
    { type: "unknown-art", url: "https://example.com/unknown.png" },
  ],
};

const ssUser = {
  response: {
    ssuser: {
      maxthreads: "2",
      maxrequestspermin: "60",
      maxrequestsperday: "1000",
      requeststoday: "1",
      maxrequestskoperday: "100",
      requestskotoday: "0",
    },
  },
};

function ssHandler(call: Call): unknown {
  if (call.url.pathname.endsWith("ssuserInfos.php")) return ssUser;
  if (call.url.pathname.endsWith("jeuRecherche.php")) {
    return { response: { jeux: [ssGame] } };
  }
  return { response: { jeu: ssGame } };
}

describe("ScreenScraper adapter", () => {
  it("searches by checksum, maps details and removes credentials from media", async () => {
    const m = mock("screenscraper", ssHandler, [ssConfig.devPassword, ssConfig.password]);
    const adapter = new ScreenScraperAdapter(ssConfig, m.http);
    const found = await adapter.fetchSearch({
      query: "Mario",
      platformCode: "fc",
      checksums: { sha1: "abc123", fileName: "mario.nes", size: 100 },
      checksumOnly: true,
    });
    assert.equal(found[0]?.sourceId, "123");
    assert.equal(found[0]?.platformCode, "fc");
    assert.equal(found[0]?.matchedBy, "checksum");
    assert.equal(m.http.limiter.concurrency, 2);
    const lookup = m.calls[1]!.url;
    assert.equal(lookup.searchParams.get("sha1"), "abc123");
    assert.equal(lookup.searchParams.get("systemeid"), "3");

    const detail = await adapter.fetchGameDetail("123", "fc");
    assert.equal(detail.titles.zh, "超级马力欧兄弟");
    assert.equal(detail.descriptions.zh, "平台游戏。");
    assert.equal(detail.releaseYear, 1985);
    assert.deepEqual(detail.genres, ["Platform"]);
    assert.equal(JSON.stringify(detail.rawPayload).includes("dev-secret"), false);
    assert.equal(JSON.stringify(detail.rawPayload).includes("ss-secret"), false);

    const media = await adapter.listMedia("123", "fc");
    assert.equal(media.media[0]?.originalType, "box-2D");
    assert.equal(media.media[0]?.region, "jp");
    assert.equal(media.media.find((x) => x.mediaType === "screenshot")?.region, null);
    assert.equal(
      media.media.find((x) => x.mediaType === "cartridge")?.romChecksum,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    assert.deepEqual(media.unknownTypes, ["unknown-art"]);
    const stored = media.media[0]!.url;
    assert.equal(new URL(stored).searchParams.has("devpassword"), false);
    assert.equal(
      new URL(adapter.authorizeMedia(stored)).searchParams.get("devpassword"),
      "dev-secret",
    );
    assert.equal(adapter.authorizeMedia("https://example.com/a.png"), "https://example.com/a.png");
    assert.equal(m.calls.length, 2);
  });

  it("falls back to title search when checksum is not found", async () => {
    const m = mock("screenscraper", (call) => {
      if (call.url.searchParams.has("sha1")) return new Response("", { status: 404 });
      return ssHandler(call);
    });
    m.http.limiter.configure({ intervalMs: 0 });
    const original = m.http.limiter.configure.bind(m.http.limiter);
    m.http.limiter.configure = (policy) => original({ ...policy, intervalMs: 0 });
    const adapter = new ScreenScraperAdapter(ssConfig, m.http);
    const found = await adapter.fetchSearch({
      query: "Mario",
      platformCode: "fc",
      checksums: { sha1: "missing" },
    });
    assert.equal(found[0]?.matchedBy, "title");
    assert.equal(m.calls.at(-1)?.url.pathname, "/api2/jeuRecherche.php");
  });

  it("pauses on daily quota errors", async () => {
    for (const status of [430, 431]) {
      const m = mock("screenscraper", (call) =>
        call.url.pathname.endsWith("ssuserInfos.php")
          ? ssUser
          : new Response("", { status }),
      );
      const original = m.http.limiter.configure.bind(m.http.limiter);
      m.http.limiter.configure = (policy) => original({ ...policy, intervalMs: 0 });
      const adapter = new ScreenScraperAdapter(ssConfig, m.http);
      await assert.rejects(
        adapter.fetchGameDetail("123"),
        (error: unknown) =>
          error instanceof ScrapeError &&
          error.kind === "quota" &&
          (error.retryAt ?? 0) > Date.now(),
      );
      const count = m.calls.length;
      await assert.rejects(adapter.fetchSearch({ query: "Mario" }), ScrapeError);
      assert.equal(m.calls.length, count);
    }
  });
});

const rvGame = {
  system: "nes",
  rom_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  title_en: "Super Mario Bros.",
  title_zh: "超级马力欧兄弟",
  description_en: "English description",
  description_zh: "中文简介",
  developer: "Nintendo",
  publisher: "Nintendo",
  year: 1985,
  genre: ["Platform"],
  region: "jp",
  assets: {
    box_front: "/images/front.png",
    screenshot: [{ url: "https://cdn.example.com/s.png", region: "world" }],
    strange: "https://cdn.example.com/x.png",
  },
};

describe("REG-Vault adapter", () => {
  it("loads checksum details, variants and media", async () => {
    const m = mock("regvault", (call) => {
      if (call.url.pathname.includes("/variants/")) {
        return {
          variants: [
            { rom_hash: "bbbb", title: "US version", region: "us", language: "en", revision: "1" },
          ],
        };
      }
      return rvGame;
    });
    const adapter = new RegVaultAdapter(
      { baseUrl: "https://api.regvault.org", apiKey: "pro-key" },
      m.http,
    );
    const found = await adapter.fetchSearch({
      query: "Mario",
      platformCode: "fc",
      checksums: { md5: rvGame.rom_hash },
    });
    assert.equal(found[0]?.sourceId, `nes/${rvGame.rom_hash}`);
    assert.equal(new Headers(m.calls[0]!.init.headers).get("authorization"), "Bearer pro-key");
    const detail = await adapter.fetchGameDetail(found[0]!.sourceId);
    assert.equal(detail.descriptions.zh, "中文简介");
    assert.equal(detail.variants[0]?.region, "us");
    assert.deepEqual(detail.regions, ["jp", "us"]);
    const media = await adapter.listMedia(found[0]!.sourceId);
    assert.equal(media.media[0]?.url, "https://api.regvault.org/images/front.png");
    assert.equal(media.media[0]?.region, "jp");
    assert.equal(media.media[1]?.region, "world");
    assert.deepEqual(media.unknownTypes, ["strange"]);
  });

  it("searches by title without an API key", async () => {
    const m = mock("regvault", (call) =>
      call.url.pathname.includes("/game/")
        ? new Response("", { status: 404 })
        : { games: [rvGame] },
    );
    const adapter = new RegVaultAdapter({ baseUrl: "https://api.regvault.org", apiKey: "" }, m.http);
    const found = await adapter.fetchSearch({
      query: "Mario",
      platformCode: "fc",
      checksums: { md5: "none" },
    });
    assert.equal(found[0]?.matchedBy, "title");
    assert.equal(m.calls[1]?.url.pathname, "/api/v1/browse");
    assert.equal(m.calls[1]?.url.searchParams.get("system"), "nes");
    assert.equal(new Headers(m.calls[1]!.init.headers).has("authorization"), false);
  });

  it("honors Retry-After on HTTP 429", async () => {
    const m = mock("regvault", () => new Response("", { status: 429, headers: { "Retry-After": "12" } }));
    const adapter = new RegVaultAdapter({ baseUrl: "https://api.regvault.org", apiKey: "" }, m.http);
    const before = Date.now();
    await assert.rejects(adapter.fetchSearch({ query: "Mario" }), (error: unknown) => {
      assert.ok(error instanceof ScrapeError);
      assert.equal(error.kind, "rate-limit");
      assert.ok((error.retryAt ?? 0) >= before + 12000);
      return true;
    });
  });
});

describe("IGDB adapter", () => {
  it("authenticates once and maps game-level metadata and media", async () => {
    const m = mock("igdb", (call) => {
      if (call.url.hostname === "id.twitch.tv") {
        return { access_token: "igdb-access-token", expires_in: 3600 };
      }
      return [
        {
          id: 42,
          name: "Super Mario Bros.",
          summary: "Platform game",
          first_release_date: 495072000,
          platforms: [18, 19],
          alternative_names: [{ name: "SMB" }],
          involved_companies: [
            { developer: true, publisher: false, company: { name: "Nintendo R&D4" } },
            { developer: false, publisher: true, company: { name: "Nintendo" } },
          ],
          genres: [{ name: "Platform" }],
          cover: { image_id: "cover1" },
          screenshots: [{ image_id: "shot1" }],
          artworks: [{ image_id: "art1" }],
        },
      ];
    });
    const adapter = new IgdbAdapter({ clientId: "client", clientSecret: "client-secret" }, m.http);
    const found = await adapter.fetchSearch({ query: 'Mario "Bros"', platformCode: "fc" });
    assert.equal(found[0]?.sourceId, "42");
    assert.equal(found[0]?.platformCode, "fc");
    assert.deepEqual(found[0]?.aliases, ["SMB"]);
    const query = String(m.calls[1]!.init.body);
    assert.ok(query.includes('search "Mario \\"Bros\\""'));
    assert.ok(query.includes("platforms = (18)"));
    assert.equal(new Headers(m.calls[1]!.init.headers).get("authorization"), "Bearer igdb-access-token");

    const detail = await adapter.fetchGameDetail("42");
    assert.equal(detail.developer, "Nintendo R&D4");
    assert.equal(detail.publisher, "Nintendo");
    assert.equal(detail.releaseYear, 1985);
    const media = await adapter.listMedia("42");
    assert.deepEqual(media.media.map((x) => x.mediaType), ["cover", "screenshot", "fanart"]);
    assert.ok(media.media.every((x) => x.region === null));
    assert.equal(m.calls.filter((c) => c.url.hostname === "id.twitch.tv").length, 1);
  });

  it("refreshes an expired token after HTTP 401", async () => {
    let queries = 0;
    const m = mock("igdb", (call) => {
      if (call.url.hostname === "id.twitch.tv") return { access_token: "token-value", expires_in: 3600 };
      queries++;
      return queries === 1 ? new Response("", { status: 401 }) : [];
    });
    const adapter = new IgdbAdapter({ clientId: "client", clientSecret: "client-secret" }, m.http);
    await assert.rejects(adapter.fetchSearch({ query: "Mario" }), ScrapeError);
    assert.deepEqual(await adapter.fetchSearch({ query: "Mario" }), []);
    assert.equal(m.calls.filter((c) => c.url.hostname === "id.twitch.tv").length, 2);
  });
});

describe("HFS-DB adapter", () => {
  const game = {
    id: 7,
    name: "Mario",
    name_en: "Super Mario Bros.",
    name_zh: "超级马力欧兄弟",
    system: { id: 36012 },
    description_zh: "中文简介",
    released_at_WORLD: "1985-09-13",
    metadata: [
      { name: "developer", value: "Nintendo" },
      { name: "editor", value: "Nintendo" },
    ],
    medias: [
      { type: "cover2d", description: "front", file: "https://db.hfsplay.fr/media/front.png", metadata: [{ name: "region", value: "jp" }] },
      { type: "screenshot", description: "title", file: "https://db.hfsplay.fr/media/title.png" },
      { type: "manual", file: "https://db.hfsplay.fr/media/manual.pdf" },
      { type: "unknown", file: "https://db.hfsplay.fr/media/x" },
    ],
  };
  const config = { baseUrl: "https://db.hfsplay.fr/api/v1", user: "hfs-user", password: "hfs-password" };

  it("authenticates and searches by MD5 first", async () => {
    const m = mock("hfsplay", (call) => {
      if (call.url.pathname.endsWith("/auth/token")) return { token: "hfs-token" };
      if (call.url.pathname.endsWith("/games/7")) return game;
      return { results: [game] };
    });
    const adapter = new HfsPlayAdapter(config, m.http);
    const found = await adapter.fetchSearch({
      query: "Mario",
      platformCode: "fc",
      checksums: { md5: "ABCDEF" },
    });
    assert.equal(found[0]?.sourceId, "7");
    assert.equal(found[0]?.matchedBy, "checksum");
    assert.equal(m.calls[1]?.url.searchParams.get("medias__md5"), "abcdef");
    assert.equal(new Headers(m.calls[1]!.init.headers).get("authorization"), "Token hfs-token");
    const detail = await adapter.fetchGameDetail("7");
    assert.equal(detail.developer, "Nintendo");
    assert.equal(detail.descriptions.zh, "中文简介");
    assert.equal(detail.releaseYear, 1985);
    const media = await adapter.listMedia("7");
    assert.deepEqual(media.media.map((x) => x.mediaType), ["cover", "title_screen", "manual"]);
    assert.equal(media.media[0]?.region, "jp");
    assert.deepEqual(media.unknownTypes, ["unknown"]);
    assert.deepEqual(await adapter.mediaHeaders("https://db.hfsplay.fr/media/front.png"), {
      Authorization: "Token hfs-token",
    });
    assert.deepEqual(await adapter.mediaHeaders("https://cdn.example.com/front.png"), {});
  });

  it("falls back to name search", async () => {
    const m = mock("hfsplay", (call) => {
      if (call.url.pathname.endsWith("/auth/token")) return { token: "hfs-token" };
      if (call.url.searchParams.has("medias__md5")) return { results: [] };
      return { results: [game, { ...game, id: 8, system: { id: 82351 } }] };
    });
    const adapter = new HfsPlayAdapter(config, m.http);
    const found = await adapter.fetchSearch({
      query: "Mario",
      platformCode: "fc",
      checksums: { md5: "abcdef" },
    });
    assert.deepEqual(found.map((x) => x.sourceId), ["7"]);
    assert.equal(m.calls.at(-1)?.url.searchParams.get("search"), "Mario");
  });
});

const launchboxXml = `<?xml version="1.0" encoding="utf-8"?>
<LaunchBox>
  <Game>
    <Name>Super Mario Bros.</Name>
    <DatabaseID>10</DatabaseID>
    <Platform>Nintendo Entertainment System</Platform>
    <Overview><![CDATA[A platform & adventure game.]]></Overview>
    <Developer>Nintendo</Developer>
    <Publisher>Nintendo</Publisher>
    <ReleaseYear>1985</ReleaseYear>
    <Genres>Platform; Adventure</Genres>
  </Game>
  <GameAlternateName>
    <DatabaseID>10</DatabaseID>
    <AlternateName>超级马力欧兄弟</AlternateName>
    <Region>China</Region>
  </GameAlternateName>
  <GameImage>
    <DatabaseID>10</DatabaseID>
    <FileName>front.png</FileName>
    <Type>Box - Front</Type>
    <Region>Japan</Region>
  </GameImage>
  <GameImage>
    <DatabaseID>10</DatabaseID>
    <FileName>../invalid.png</FileName>
    <Type>Screenshot - Gameplay</Type>
  </GameImage>
  <GameImage>
    <DatabaseID>10</DatabaseID>
    <FileName>other.png</FileName>
    <Type>Unknown Type</Type>
  </GameImage>
</LaunchBox>`;

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 生成不压缩的 ZIP，用于测试官方压缩包解析。 */
function zip(name: string, content: string): Buffer {
  const fileName = Buffer.from(name);
  const data = Buffer.from(content);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  const centralOffset = local.length + fileName.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fileName.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, fileName, data, central, fileName, end]);
}

class MemoryLaunchBox implements LaunchBoxStore {
  records: LaunchBoxRecord[] = [];
  index: {
    archiveId: string;
    etag: string | null;
    lastModified: string | null;
    gameCount: number;
    importedAt: Date;
    checkedAt: Date;
  } | null = null;
  replacements = 0;

  async get(id: string): Promise<LaunchBoxRecord | null> {
    return this.records.find((r) => r.id === id) ?? null;
  }
  async search(query: string, platform?: string): Promise<LaunchBoxRecord[]> {
    return this.records.filter(
      (r) =>
        (!platform || r.platform === platform) &&
        [r.name, ...r.aliases.map((a) => a.name)].some((name) =>
          normalizeTitle(name).includes(normalizeTitle(query)),
        ),
    );
  }
  async available(): Promise<boolean> {
    return this.index !== null;
  }
  async state(): Promise<MemoryLaunchBox["index"]> {
    return this.index;
  }
  async touch(): Promise<void> {
    if (this.index) this.index.checkedAt = new Date();
  }
  async replace(
    records: LaunchBoxRecord[],
    info: { archiveId: string; etag: string | null; lastModified: string | null },
  ): Promise<void> {
    this.records = records;
    this.replacements++;
    this.index = {
      ...info,
      gameCount: records.length,
      importedAt: new Date(),
      checkedAt: new Date(),
    };
  }
}

describe("LaunchBox adapter", () => {
  const config = {
    archiveUrl: "https://gamesdb.launchbox-app.com/Metadata.zip",
    refreshHours: 168,
  };

  it("imports the official archive and skips unchanged versions", async () => {
    const archive = zip("Metadata.xml", launchboxXml);
    const m = mock("launchbox", (call) => {
      assert.equal(call.url.toString(), config.archiveUrl);
      if (new Headers(call.init.headers).get("if-none-match") === '"v1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(new Uint8Array(archive), { headers: { etag: '"v1"' } });
    });
    const store = new MemoryLaunchBox();
    const adapter = new LaunchBoxAdapter(config, m.http, store);
    assert.equal(await adapter.isConfigured(), false);
    assert.equal((await adapter.importArchive()).imported, true);
    assert.equal(await adapter.isConfigured(), true);

    const found = await adapter.fetchSearch({ query: "超级马力欧兄弟", platformCode: "fc" });
    assert.equal(found[0]?.sourceId, "10");
    assert.equal(found[0]?.platformCode, "fc");
    const detail = await adapter.fetchGameDetail("10");
    assert.equal(detail.titles.zh, "超级马力欧兄弟");
    assert.equal(detail.descriptions.en, "A platform & adventure game.");
    assert.deepEqual(detail.genres, ["Platform", "Adventure"]);
    const media = await adapter.listMedia("10");
    assert.deepEqual(media.media, [
      {
        mediaType: "cover",
        region: "jp",
        url: "https://images.launchbox-app.com/front.png",
        originalType: "Box - Front",
      },
    ]);
    assert.deepEqual(media.unknownTypes, ["Unknown Type"]);

    assert.equal((await adapter.importArchive()).imported, false);
    assert.equal((await adapter.importArchive(true)).imported, true);
    assert.equal(store.replacements, 2);
  });

  it("keeps the previous index when a new archive is invalid", async () => {
    let body = zip("Metadata.xml", launchboxXml);
    const m = mock("launchbox", () => new Response(new Uint8Array(body)));
    const store = new MemoryLaunchBox();
    const adapter = new LaunchBoxAdapter(config, m.http, store);
    await adapter.importArchive();
    body = zip("Other.xml", "<LaunchBox/>");
    await assert.rejects(adapter.importArchive());
    assert.equal(store.records.length, 1);
    assert.equal(store.replacements, 1);
  });

  it("parses a local archive", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-test-"));
    try {
      const file = path.join(dir, "Metadata.zip");
      await fs.writeFile(file, zip("Metadata.xml", launchboxXml));
      assert.equal((await parseLaunchBoxArchive(file))[0]?.id, "10");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("unconfigured adapters", () => {
  it("disable all requests", async () => {
    const never: Handler = () => {
      throw new Error("不应发送请求");
    };
    const mocks = [
      mock("screenscraper", never),
      mock("launchbox", never),
      mock("regvault", never),
      mock("hfsplay", never),
      mock("igdb", never),
    ];
    const adapters: ScrapeAdapter[] = [
      new ScreenScraperAdapter({ ...ssConfig, password: "" }, mocks[0]!.http),
      new LaunchBoxAdapter({ archiveUrl: "", refreshHours: 168 }, mocks[1]!.http, new MemoryLaunchBox()),
      new RegVaultAdapter({ baseUrl: "", apiKey: "" }, mocks[2]!.http),
      new HfsPlayAdapter({ baseUrl: "https://db.hfsplay.fr/api/v1", user: "", password: "" }, mocks[3]!.http),
      new IgdbAdapter({ clientId: "", clientSecret: "" }, mocks[4]!.http),
    ];
    for (const adapter of adapters) {
      assert.equal(await adapter.isConfigured(), false);
      await assert.rejects(
        adapter.fetchSearch({ query: "Mario" }),
        (error: unknown) => error instanceof ScrapeError && error.kind === "disabled",
      );
      await assert.rejects(adapter.fetchGameDetail("1"), ScrapeError);
      await assert.rejects(adapter.listMedia("1"), ScrapeError);
    }
    assert.equal(mocks.reduce((sum, m) => sum + m.calls.length, 0), 0);
  });
});

describe("rate limiting", () => {
  it("parses Retry-After and enforces daily limits", async () => {
    assert.equal(parseRetryAfter("3"), 3000);
    assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 5_000), 5000);
    assert.equal(parseRetryAfter(null), undefined);
    const limiter = new RateLimiter("regvault", { concurrency: 1, intervalMs: 0, dailyLimit: 1 });
    assert.equal(await limiter.run(async () => "ok"), "ok");
    await assert.rejects(
      limiter.run(async () => "again"),
      (error: unknown) => error instanceof ScrapeError && error.kind === "quota",
    );
  });
});

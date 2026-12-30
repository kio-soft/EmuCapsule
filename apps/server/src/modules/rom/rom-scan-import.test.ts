import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { crc32 } from "node:zlib";
import { describe, it } from "node:test";
import type { PrismaService } from "../../prisma/prisma.service";
import { SettingsService } from "../settings/settings.module";
import {
  LocalStorageService,
  ROM_CATALOG,
  ROM_PATHS,
} from "../storage/local-storage.service";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import type { RomPathRecord } from "../storage/storage.service";
import { openRomFile, romHasFile } from "./rom-file";
import { RomController } from "./rom.module";
import { checksumFile, collectPayloadFiles } from "../cloud-link/archive";
import { RomScanImportService } from "./rom-scan-import.service";
import { RomScanJobService } from "./rom-scan-job.service";

const PLATFORM_ID = "plat_fc";

interface PlatformRow {
  id: string;
  name: string;
}

interface RomRow {
  id: string;
  platformId: string;
  fileName: string;
  size: bigint;
  crc32: string | null;
  md5: string | null;
  sha1: string | null;
  storageKey: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface FindManyArgs {
  where?: Record<string, unknown>;
  select?: Record<string, unknown>;
  include?: Record<string, unknown>;
}

function storedZip(fileName: string, content: Buffer): Buffer {
  return storedZipEntries([[fileName, content]]);
}

function storedZipEntries(entries: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [fileName, content] of entries) {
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
    central.writeUInt32LE(offset, 42);
    const localEntry = Buffer.concat([local, name, content]);
    locals.push(localEntry);
    centrals.push(central, name);
    offset += localEntry.length;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, directory, end]);
}

class MemoryPrisma {
  readonly platforms = new Map<string, PlatformRow>();
  readonly roms = new Map<string, RomRow>();
  private nextId = 1;

  readonly platform = {
    findUnique: async ({ where }: { where: { id: string } }) => this.platforms.get(where.id) ?? null,
  };

  readonly rom = {
    findMany: async (args: FindManyArgs = {}) => {
      const rows = [...this.roms.values()]
        .filter((row) => matchesRom(row, args.where))
        .sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id.localeCompare(b.id));
      return rows.map((row) => this.present(row, args));
    },
    findUnique: async (args: { where: { id: string }; include?: Record<string, unknown> }) => {
      const row = this.roms.get(args.where.id);
      return row ? this.present(row, args) : null;
    },
    findFirst: async (args: FindManyArgs = {}) => {
      const row = [...this.roms.values()].find((item) => matchesRom(item, args.where));
      return row ? this.present(row, args) : null;
    },
    count: async (args: { where?: Record<string, unknown> } = {}) =>
      [...this.roms.values()].filter((row) => matchesRom(row, args.where)).length,
    create: async ({ data }: { data: Partial<RomRow> & Pick<RomRow, "platformId" | "fileName" | "size"> }) => {
      const now = new Date();
      const row: RomRow = {
        id: `rom_${this.nextId++}`,
        platformId: data.platformId,
        fileName: data.fileName,
        size: BigInt(data.size),
        crc32: data.crc32 ?? null,
        md5: data.md5 ?? null,
        sha1: data.sha1 ?? null,
        storageKey: data.storageKey ?? null,
        notes: data.notes ?? null,
        createdAt: now,
        updatedAt: now,
      };
      this.roms.set(row.id, row);
      return { ...row };
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const row = this.roms.get(where.id);
      if (!row) throw new Error(`missing rom ${where.id}`);
      this.roms.delete(where.id);
      return { ...row };
    },
    deleteMany: async ({ where }: { where?: Record<string, unknown> } = {}) => {
      let count = 0;
      for (const [id, row] of this.roms) {
        if (!matchesRom(row, where)) continue;
        if (where?.releases || where?.media || where?.cloudLinks) continue;
        this.roms.delete(id);
        count += 1;
      }
      return { count };
    },
  };

  readonly mediaAsset = {
    count: async () => 0,
  };

  write<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    return fn(this);
  }

  private present(row: RomRow, args: FindManyArgs): Record<string, unknown> {
    const full = {
      ...row,
      platform: { name: this.platforms.get(row.platformId)?.name ?? "" },
      releases: [],
      media: [],
    };
    if (args.select) {
      const selected: Record<string, unknown> = {};
      for (const key of Object.keys(args.select)) {
        selected[key] = full[key as keyof typeof full];
      }
      return selected;
    }
    return full;
  }
}

function matchesRom(row: RomRow, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  if (Array.isArray(where.OR) && !where.OR.some((part) => matchesRom(row, part as Record<string, unknown>))) {
    return false;
  }
  if (typeof where.id === "string" && row.id !== where.id) return false;
  if (where.id && typeof where.id === "object") {
    const ids = (where.id as { in?: string[] }).in;
    if (Array.isArray(ids) && !ids.includes(row.id)) return false;
  }
  if (typeof where.platformId === "string" && row.platformId !== where.platformId) return false;
  if (typeof where.md5 === "string" && row.md5 !== where.md5) return false;
  if (where.md5 && typeof where.md5 === "object" && "not" in where.md5 && (where.md5 as { not: unknown }).not === null && row.md5 === null) {
    return false;
  }
  if (where.storageKey === null && row.storageKey !== null) return false;
  if (typeof where.storageKey === "string" && row.storageKey !== where.storageKey) return false;
  if (where.storageKey && typeof where.storageKey === "object") {
    const key = where.storageKey as { not?: unknown; in?: string[] };
    if (key.not === null && row.storageKey === null) return false;
    if (Array.isArray(key.in) && (!row.storageKey || !key.in.includes(row.storageKey))) return false;
  }
  return true;
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function listWarehouseRoms(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else found.push(path.relative(root, full));
    }
  };
  await walk(path.join(root, "roms"));
  return found.sort();
}

interface Harness {
  library: string;
  scan: string;
  storage: LocalStorageService;
  prisma: MemoryPrisma;
  settings: SettingsService;
  scanImport: RomScanImportService;
  scanJobs: RomScanJobService;
  controller: RomController;
}

/** 拦住数据库写入，让扫描停在导入阶段。 */
function holdWrites(prisma: MemoryPrisma): { reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let arrive!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  prisma.write = async (fn) => {
    arrive();
    await gate;
    return fn(prisma);
  };
  return { reached, release };
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error) => (error as { code?: string }).code === code;
}

async function withHarness(run: (harness: Harness) => Promise<void>): Promise<void> {
  const library = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-library-"));
  const scan = await fs.mkdtemp(path.join(os.tmpdir(), "emucapsule-scan-"));
  try {
    const storage = new LocalStorageService(library);
    const prisma = new MemoryPrisma();
    prisma.platforms.set(PLATFORM_ID, { id: PLATFORM_ID, name: "FC" });
    const settings = new SettingsService(storage, { getOrThrow: () => library } as never);
    settings.scanDirs = () => [scan];
    const scanImport = new RomScanImportService(prisma as unknown as PrismaService, storage, settings);
    const scanJobs = new RomScanJobService(scanImport, settings);
    const controller = new RomController(
      prisma as unknown as PrismaService,
      storage,
      new StorageCleanupService(storage),
      {} as never,
      { getOrThrow: () => "api" } as never,
      { syncRom: async () => undefined, syncStorageKey: async () => undefined } as never,
      scanJobs,
    );
    try {
      await run({ library, scan, storage, prisma, settings, scanImport, scanJobs, controller });
    } finally {
      await scanJobs.onModuleDestroy();
    }
  } finally {
    await fs.rm(library, { recursive: true, force: true });
    await fs.rm(scan, { recursive: true, force: true });
  }
}

describe("rom scan import", () => {
  it("indexes a zip by the inner file MD5 and name", async () => {
    await withHarness(async ({ library, scan, storage, prisma, scanImport }) => {
      const payload = Buffer.from("inner-rom-bytes");
      const zipPath = path.join(scan, "bundle.zip");
      await fs.writeFile(zipPath, storedZip("Super Mario.nes", payload));
      const inner = {
        md5: createHash("md5").update(payload).digest("hex"),
      };
      const zipMd5 = createHash("md5").update(await fs.readFile(zipPath)).digest("hex");
      assert.notEqual(zipMd5, inner.md5);

      const result = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(result.scanned, 1);
      assert.equal(result.created, 1);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.failed, []);

      const paths = JSON.parse(await fs.readFile(path.join(library, ROM_PATHS), "utf8")) as Record<
        string,
        RomPathRecord[]
      >;
      assert.equal(paths[zipMd5], undefined);
      assert.deepEqual(paths[inner.md5], [
        { path: zipPath, fileName: "Super Mario.nes", archive: "zip" },
      ]);
      const catalog = JSON.parse(await fs.readFile(path.join(library, ROM_CATALOG), "utf8")) as Record<
        string,
        { fileNames: string[]; md5: string }
      >;
      assert.equal(catalog[zipMd5], undefined);
      assert.deepEqual(catalog[inner.md5]?.fileNames, ["Super Mario.nes"]);
      assert.equal(catalog[inner.md5]?.md5, inner.md5);
      assert.deepEqual(await listWarehouseRoms(library), []);
      const roms = [...prisma.roms.values()];
      assert.equal(roms.length, 1);
      assert.equal(roms[0]?.md5, inner.md5);
      assert.equal(roms[0]?.fileName, "Super Mario.nes");
      assert.equal(roms[0]?.storageKey, null);
      assert.equal(await fs.readFile(zipPath).then((bytes) => bytes.length > 0), true);
      assert.equal(await storage.hasExistingRomPath(inner.md5), true);
    });
  });

  it("appends a new MD5 to roms.json and merges a newly seen file name", async () => {
    await withHarness(async ({ library, scan, scanImport }) => {
      const payload = Buffer.from("123456789");
      const first = path.join(scan, "mario.nes");
      await fs.writeFile(first, payload);
      const firstScan = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(firstScan.created, 1);
      assert.equal(firstScan.fileNamesAdded, 0);
      let catalog = JSON.parse(await fs.readFile(path.join(library, ROM_CATALOG), "utf8")) as Record<
        string,
        { crc32: string; md5: string; sha1: string; size: number; fileNames: string[] }
      >;
      assert.deepEqual(catalog["25f9e794323b453885f5181f1b624d0b"], {
        crc32: "cbf43926",
        md5: "25f9e794323b453885f5181f1b624d0b",
        sha1: "f7c3bc1d808e04732adf679965ccc34ca7ae3441",
        size: 9,
        fileNames: ["mario.nes"],
        cloudLinks: [],
      });

      await fs.writeFile(path.join(scan, "mario-copy.nes"), payload);
      const secondScan = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(secondScan.created, 0);
      assert.equal(secondScan.fileNamesAdded, 1);
      catalog = JSON.parse(await fs.readFile(path.join(library, ROM_CATALOG), "utf8"));
      assert.deepEqual(catalog["25f9e794323b453885f5181f1b624d0b"]?.fileNames, [
        "mario.nes",
        "mario-copy.nes",
      ]);
    });
  });

  it("does not copy scanned user files into the warehouse roms directory", async () => {
    await withHarness(async ({ library, scan, scanImport }) => {
      const loose = path.join(scan, "mario.nes");
      const nestedDir = path.join(scan, "nested");
      await fs.mkdir(nestedDir);
      const nested = path.join(nestedDir, "zelda.nes");
      await fs.writeFile(loose, "123456789");
      await fs.writeFile(nested, "nested-rom");
      const result = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(result.created, 2);
      assert.equal(await fs.readFile(loose, "utf8"), "123456789");
      assert.equal(await fs.readFile(nested, "utf8"), "nested-rom");
      assert.deepEqual(await listWarehouseRoms(library), []);
      await assert.rejects(() => fs.stat(path.join(library, "roms")));
    });
  });

  it("keeps distinct Roms separate even when their titles match", async () => {
    await withHarness(async ({ scan, prisma, scanImport }) => {
      const names = [
        "Gekikame Ninja Den (Japan).nes",
        "Teenage Mutant Ninja Turtles (Italy).nes",
        "Teenage Mutant Ninja Turtles (USA).nes",
      ];
      for (const name of names) await fs.writeFile(path.join(scan, name), `bytes of ${name}`);

      // MemoryPrisma has no game, release or releaseRom models, so any grouping attempt fails.
      const result = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(result.created, 3);
      assert.deepEqual(result.failed, []);
      assert.deepEqual([...prisma.roms.values()].map((row) => row.fileName).sort(), names);
    });
  });

  it("imports only files with the requested extensions, including inside zips", async () => {
    await withHarness(async ({ library, scan, prisma, controller, scanJobs }) => {
      const bytes = (value: string): Buffer => Buffer.from(value);
      await fs.writeFile(path.join(scan, "Mario.NES"), "mario");
      await fs.writeFile(path.join(scan, "Mario.sav"), "mario-save");
      await fs.writeFile(path.join(scan, "README"), "readme");
      await fs.writeFile(path.join(scan, "save.sav.zip"), storedZip("save.sav", bytes("save")));
      await fs.writeFile(
        path.join(scan, "mixed.zip"),
        storedZipEntries([
          ["readme.txt", bytes("text")],
          ["Zelda.fds", bytes("zelda")],
        ]),
      );
      await fs.writeFile(
        path.join(scan, "outer.zip"),
        storedZip(
          "inner.zip",
          storedZipEntries([
            ["Metroid.nes", bytes("metroid")],
            ["Metroid.sav", bytes("metroid-save")],
          ]),
        ),
      );

      const started = await controller.importScan({
        platformId: PLATFORM_ID,
        extensions: ["nes", ".FDS", "*.nes"],
      });
      assert.deepEqual(started.extensions, [".nes", ".fds"]);
      await scanJobs.settled(started.id);
      const job = controller.getScanJob(started.id);
      assert.equal(job.status, "completed");
      assert.equal(job.progress.done, 4);
      assert.equal(job.progress.total, 4);
      assert.deepEqual([...job.createdRomIds].sort(), [...prisma.roms.keys()].sort());
      const result = job.result;
      assert.ok(result);
      assert.equal(result.scanned, 6);
      assert.equal(result.created, 3);
      assert.equal(result.filtered, 5);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.failed, []);
      assert.deepEqual([...prisma.roms.values()].map((row) => row.fileName).sort(), [
        "Mario.NES",
        "Metroid.nes",
        "Zelda.fds",
      ]);
      for (const file of [ROM_CATALOG, ROM_PATHS]) {
        const index = JSON.parse(await fs.readFile(path.join(library, file), "utf8")) as object;
        assert.equal(Object.keys(index).length, 3);
      }
    });
  });

  it("runs in the background, reports progress and allows one job at a time", async () => {
    await withHarness(async ({ library, scan, prisma, settings, controller, scanJobs }) => {
      const files = [path.join(scan, "a.nes"), path.join(scan, "b.nes")];
      await fs.writeFile(files[0]!, "123456789");
      await fs.writeFile(files[1]!, "987654321");
      await fs.writeFile(path.join(scan, "notes.txt"), "text");
      const gate = holdWrites(prisma);
      const input = { platformId: PLATFORM_ID, extensions: [".nes"] };

      const started = await controller.importScan(input);
      assert.equal(started.status, "running");
      assert.equal(started.platformName, "FC");
      assert.equal(started.result, null);
      await gate.reached;

      const running = controller.getScanJob(started.id);
      assert.equal(running.phase, "importing");
      assert.equal(running.progress.done, 0);
      assert.equal(running.progress.total, 2);
      assert.ok(files.includes(running.progress.currentPath ?? ""));
      assert.equal(running.progress.currentBytes, 9);
      assert.equal(running.progress.currentTotalBytes, 9);
      assert.equal(running.counts.filtered, 1);
      assert.equal(controller.listScanJobs({}).data[0]?.id, started.id);
      await assert.rejects(() => controller.importScan(input), hasCode("ROM_SCAN_JOB_ACTIVE"));
      await assert.rejects(
        () => settings.update({ libraryDir: `${library}-moved` }),
        hasCode("ROM_SCAN_JOB_ACTIVE"),
      );

      gate.release();
      const done = await scanJobs.settled(started.id);
      assert.equal(done.status, "completed");
      assert.equal(done.counts.created, 2);
      assert.equal(done.progress.currentPath, null);
      assert.ok(done.finishedAt);
      settings.holdLibraryForScan()();

      const next = await controller.importScan(input);
      await scanJobs.settled(next.id);
      assert.deepEqual(controller.listScanJobs({}).data.map((job) => job.id), [next.id, started.id]);
    });
  });

  it("rejects invalid jobs before starting them", async () => {
    await withHarness(async ({ settings, controller }) => {
      await assert.rejects(
        () => controller.importScan({ platformId: "missing", extensions: [".nes"] }),
        hasCode("PLATFORM_NOT_FOUND"),
      );
      settings.scanDirs = () => [];
      await assert.rejects(
        () => controller.importScan({ platformId: PLATFORM_ID, extensions: [".nes"] }),
        hasCode("ROM_SCAN_DIRS_EMPTY"),
      );
      assert.equal(controller.listScanJobs({}).meta.total, 0);
      assert.throws(() => controller.getScanJob("missing"), hasCode("ROM_SCAN_JOB_NOT_FOUND"));
    });
  });

  it("keeps imported Roms and their paths when a job is cancelled", async () => {
    await withHarness(async ({ library, scan, storage, prisma, controller, scanJobs }) => {
      await fs.writeFile(path.join(scan, "a.nes"), "123456789");
      await fs.writeFile(path.join(scan, "b.zip"), storedZip("b.nes", Buffer.from("zelda")));
      const gate = holdWrites(prisma);
      const started = await controller.importScan({ platformId: PLATFORM_ID, extensions: [".nes"] });
      await gate.reached;
      assert.equal(controller.cancelScanJob(started.id).status, "cancelling");
      gate.release();

      const job = await scanJobs.settled(started.id);
      assert.equal(job.status, "cancelled");
      assert.equal(job.result?.created, 1);
      assert.deepEqual(job.result?.failed, []);
      assert.equal(prisma.roms.size, 1);
      const [rom] = [...prisma.roms.values()];
      assert.equal(await storage.hasExistingRomPath(rom?.md5 ?? ""), true);
      assert.deepEqual(await fs.readdir(path.join(library, ".tmp")), []);
      assert.equal(controller.cancelScanJob(started.id).status, "cancelled");
    });
  });

  it("stops extracting and hashing when aborted", async () => {
    await withHarness(async ({ library, scan }) => {
      const zipPath = path.join(scan, "a.zip");
      await fs.writeFile(zipPath, storedZip("a.nes", Buffer.alloc(256 * 1024, 1)));
      await assert.rejects(
        () => collectPayloadFiles(zipPath, "a.zip", library, 1e9, AbortSignal.abort()),
        { name: "AbortError" },
      );
      const controller = new AbortController();
      let read = 0;
      await assert.rejects(
        () =>
          checksumFile(zipPath, "a.zip", {
            signal: controller.signal,
            onBytes: (bytes) => {
              read += bytes;
              controller.abort();
            },
          }),
        { name: "AbortError" },
      );
      assert.ok(read > 0 && read < 256 * 1024);
    });
  });

  it("records an interrupted job as failed and saves earlier paths", async () => {
    await withHarness(async ({ scan, storage, prisma, controller, scanJobs }) => {
      await fs.writeFile(path.join(scan, "a.nes"), "123456789");
      await fs.writeFile(path.join(scan, "b.nes"), "zelda");
      let writes = 0;
      prisma.write = async (fn) => {
        if (++writes > 1) throw new Error("database exploded");
        return fn(prisma);
      };
      const started = await controller.importScan({ platformId: PLATFORM_ID, extensions: [".nes"] });
      const job = await scanJobs.settled(started.id);
      assert.equal(job.status, "failed");
      assert.equal(job.error, "服务器内部错误");
      assert.equal(job.result?.created, 1);
      const [rom] = [...prisma.roms.values()];
      assert.equal(await storage.hasExistingRomPath(rom?.md5 ?? ""), true);
    });
  });

  it("still reports unsupported archives when filtering by extension", async () => {
    await withHarness(async ({ scan, scanImport }) => {
      await fs.writeFile(path.join(scan, "bundle.7z"), "not really 7z");
      const result = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(result.filtered, 0);
      assert.equal(result.failed.length, 1);
    });
  });

  it("rejects missing, invalid and archive extensions", async () => {
    await withHarness(async ({ controller }) => {
      for (const extensions of [undefined, [], ["*"], [".zip"], ["7z"]]) {
        assert.throws(
          () => controller.importScan({ platformId: PLATFORM_ID, extensions }),
          (error: unknown) => (error as { getStatus?: () => number }).getStatus?.() === 400,
        );
      }
    });
  });

  it("does not create a second Rom for the same platform and MD5 on rescan", async () => {
    await withHarness(async ({ scan, prisma, scanImport }) => {
      await fs.writeFile(path.join(scan, "mario.nes"), "123456789");
      const first = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(first.created, 1);
      const second = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(second.created, 0);
      assert.equal(second.scanned, 1);
      assert.equal(prisma.roms.size, 1);
    });
  });

  it("downloads bytes from the original path and from a file inside a zip", async () => {
    await withHarness(async ({ scan, storage, prisma, scanImport }) => {
      const payload = Buffer.from("123456789");
      const loose = path.join(scan, "mario.nes");
      const archive = path.join(scan, "zelda.zip");
      const inner = Buffer.from("zelda-rom-bytes");
      await fs.writeFile(loose, payload);
      await fs.writeFile(archive, storedZip("Zelda.nes", inner));
      const result = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(result.created, 2);

      const looseRom = [...prisma.roms.values()].find((row) => row.fileName === "mario.nes");
      assert.ok(looseRom);
      assert.equal(await romHasFile(storage, looseRom), true);
      const looseOpened = await openRomFile(storage, looseRom);
      assert.ok(looseOpened);
      try {
        assert.equal(looseOpened.size, payload.length);
        assert.deepEqual(await collect(await looseOpened.read()), payload);
      } finally {
        await looseOpened.dispose();
      }

      const zipRom = [...prisma.roms.values()].find((row) => row.fileName === "Zelda.nes");
      assert.ok(zipRom);
      assert.equal(await romHasFile(storage, zipRom), true);
      const zipOpened = await openRomFile(storage, zipRom);
      assert.ok(zipOpened);
      try {
        assert.equal(zipOpened.size, inner.length);
        assert.deepEqual(await collect(await zipOpened.read()), inner);
      } finally {
        await zipOpened.dispose();
      }
    });
  });

  it("skips a file whose SHA-1 or size conflicts with the catalog", async () => {
    await withHarness(async ({ library, scan, prisma, scanImport }) => {
      const payload = Buffer.from("123456789");
      const conflicted = path.join(scan, "conflict.nes");
      await fs.writeFile(conflicted, payload);
      await fs.writeFile(
        path.join(library, ROM_CATALOG),
        `${JSON.stringify({
          "25f9e794323b453885f5181f1b624d0b": {
            crc32: "cbf43926",
            md5: "25f9e794323b453885f5181f1b624d0b",
            sha1: "0".repeat(40),
            size: 9,
            fileNames: ["other.nes"],
            cloudLinks: [],
          },
        }, null, 2)}\n`,
      );
      const sha1Conflict = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(sha1Conflict.created, 0);
      assert.equal(sha1Conflict.skipped.length, 1);
      assert.match(sha1Conflict.skipped[0]?.reason ?? "", /SHA-1|大小/);
      assert.equal(prisma.roms.size, 0);
      assert.equal(await fs.readFile(conflicted, "utf8"), "123456789");

      await fs.writeFile(
        path.join(library, ROM_CATALOG),
        `${JSON.stringify({
          "25f9e794323b453885f5181f1b624d0b": {
            crc32: "cbf43926",
            md5: "25f9e794323b453885f5181f1b624d0b",
            sha1: "f7c3bc1d808e04732adf679965ccc34ca7ae3441",
            size: 10,
            fileNames: ["other.nes"],
            cloudLinks: [],
          },
        }, null, 2)}\n`,
      );
      const sizeConflict = await scanImport.run(PLATFORM_ID, [".nes"]);
      assert.equal(sizeConflict.created, 0);
      assert.equal(sizeConflict.skipped.length, 1);
      assert.match(sizeConflict.skipped[0]?.reason ?? "", /SHA-1|大小/);
      assert.equal(prisma.roms.size, 0);
    });
  });

  it("reports scanned Roms whose paths are all missing", async () => {
    await withHarness(async ({ scan, prisma, scanImport, controller }) => {
      const romPath = path.join(scan, "mario.nes");
      await fs.writeFile(romPath, "123456789");
      await scanImport.run(PLATFORM_ID, [".nes"]);
      const rom = [...prisma.roms.values()][0];
      assert.ok(rom);
      const before = await controller.scan();
      assert.equal(before.scanned, 1);
      assert.deepEqual(before.missing, []);

      await fs.rm(romPath);
      const after = await controller.scan();
      assert.equal(after.scanned, 1);
      assert.equal(after.missing.length, 1);
      assert.equal(after.missing[0]?.id, rom.id);
      assert.equal(after.missing[0]?.storageKey, null);
      assert.equal(after.missing[0]?.md5, rom.md5);
    });
  });

  it("pages unattached Roms by group and searches every file name", async () => {
    await withHarness(async ({ scan, prisma, scanImport, controller }) => {
      for (const name of ["alpha.nes", "bravo.nes", "charlie.nes"]) {
        await fs.writeFile(path.join(scan, name), `bytes of ${name}`);
      }
      await scanImport.run(PLATFORM_ID, [".nes"]);
      const alpha = [...prisma.roms.values()].find((row) => row.fileName === "alpha.nes")!;
      await controller.addFileName(alpha.id, { fileName: "Hidden Alias.nes" });
      const duplicate = await prisma.rom.create({
        data: { platformId: PLATFORM_ID, fileName: "zulu.nes", size: 0n, sha1: alpha.sha1 },
      });
      await prisma.rom.create({
        data: { platformId: "plat_gb", fileName: "delta.gb", size: 0n, sha1: alpha.sha1 },
      });
      await prisma.rom.create({ data: { platformId: PLATFORM_ID, fileName: "echo.nes", size: 0n } });
      await prisma.rom.create({ data: { platformId: PLATFORM_ID, fileName: "foxtrot.nes", size: 0n } });

      const first = await controller.unattachedGroups({ page: "1", pageSize: "2" });
      assert.deepEqual(first.meta, { page: 1, pageSize: 2, total: 6 });
      assert.deepEqual(first.data[0]?.roms.map((rom) => rom.id), [alpha.id, duplicate.id]);
      assert.deepEqual(first.data[0]?.roms[0]?.fileNames, ["alpha.nes", "Hidden Alias.nes"]);
      assert.deepEqual(first.data[0]?.roms.map((rom) => rom.hasFile), [true, false]);
      assert.equal("storageKey" in first.data[0]!.roms[0]!, false);

      const last = await controller.unattachedGroups({ page: "3", pageSize: "2" });
      assert.deepEqual(last.data.map((group) => group.roms[0]?.fileName), ["echo.nes", "foxtrot.nes"]);

      for (const q of ["hidden alias", "ZULU"]) {
        const found = await controller.unattachedGroups({ q });
        assert.equal(found.meta.total, 1);
        assert.deepEqual(found.data[0]?.roms.map((rom) => rom.id), [alpha.id, duplicate.id]);
      }
      assert.equal((await controller.unattachedGroups({ q: "nothing" })).meta.total, 0);
    });
  });

  it("lists the unattached Roms created by one scan job", async () => {
    await withHarness(async ({ scan, prisma, controller, scanJobs }) => {
      await prisma.rom.create({ data: { platformId: PLATFORM_ID, fileName: "older.nes", size: 0n } });
      await fs.writeFile(path.join(scan, "b.nes"), "b");
      await fs.writeFile(path.join(scan, "a.nes"), "a");
      const started = await controller.importScan({ platformId: PLATFORM_ID, extensions: [".nes"] });
      await scanJobs.settled(started.id);
      const { data } = await controller.unattachedScanRoms(started.id);
      assert.deepEqual(data.map((rom) => rom.fileName), ["a.nes", "b.nes"]);
      await assert.rejects(() => controller.unattachedScanRoms("missing"), hasCode("ROM_SCAN_JOB_NOT_FOUND"));
    });
  });

  it("prunes only missing paths from the index", async () => {
    await withHarness(async ({ scan, storage, prisma, scanImport }) => {
      for (let i = 0; i < 20; i++) await fs.writeFile(path.join(scan, `rom-${i}.nes`), `rom ${i % 10}`);
      await scanImport.run(PLATFORM_ID, [".nes"]);
      const md5Of = (i: number) => createHash("md5").update(`rom ${i}`).digest("hex");
      assert.equal(prisma.roms.size, 10);
      await fs.rm(path.join(scan, "rom-0.nes"));
      await fs.rm(path.join(scan, "rom-1.nes"));
      await fs.rm(path.join(scan, "rom-11.nes"));
      await storage.pruneRomPaths();
      assert.deepEqual((await storage.readRomPaths(md5Of(0))).map((r) => r.fileName), ["rom-10.nes"]);
      assert.deepEqual(await storage.readRomPaths(md5Of(1)), []);
      assert.equal((await storage.readRomPaths(md5Of(2))).length, 2);
    });
  });

  it("deletes a scanned Rom without removing the user's file", async () => {
    await withHarness(async ({ scan, storage, prisma, scanImport, controller }) => {
      const romPath = path.join(scan, "mario.nes");
      await fs.writeFile(romPath, "123456789");
      await scanImport.run(PLATFORM_ID, [".nes"]);
      const rom = [...prisma.roms.values()][0];
      assert.ok(rom);
      await controller.remove(rom.id);
      assert.equal(prisma.roms.size, 0);
      assert.equal(await fs.readFile(romPath, "utf8"), "123456789");
      assert.deepEqual(await storage.readRomPaths(rom.md5 ?? ""), []);
    });
  });
});

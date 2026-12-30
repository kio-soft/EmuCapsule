import {
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  OnModuleInit,
  Patch,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { ApiError } from "../../common/errors";
import { parsePatch } from "../../common/validation";
import { StorageService } from "../storage/storage.service";

const libraryDir = z
  .string()
  .trim()
  .min(1, "不能为空")
  .max(1000, "长度不能超过 1000 个字符")
  .refine((value) => !value.includes("\u0000"), "不能包含空字符")
  .refine((value) => path.isAbsolute(value), "游戏仓库目录必须是绝对路径");

const scanDir = z
  .string()
  .trim()
  .min(1, "不能为空")
  .max(1000, "长度不能超过 1000 个字符")
  .refine((value) => !value.includes("\u0000"), "不能包含空字符");

const updateSchema = z
  .object({
    libraryDir: libraryDir.optional(),
    romScanDirs: z.array(scanDir).max(100, "扫描目录不能超过 100 个").optional(),
  })
  .strict();

interface RuntimeSettings {
  libraryDir?: string;
  romScanDirs?: unknown;
}

export interface SettingsDto {
  libraryDir: string;
  defaultLibraryDir: string;
  romScanDirs: string[];
}

@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly file: string;
  private readonly defaultLibraryDir: string;
  private savedLibraryDir: string | undefined;
  private romScanDirs: string[] = [];
  private scanActive = false;
  private relocating = false;

  constructor(
    private readonly storage: StorageService,
    config: ConfigService,
  ) {
    this.file = path.resolve("data", "runtime-settings.json");
    this.defaultLibraryDir = path.resolve(config.getOrThrow<string>("storageLocalRoot"));
  }

  async onModuleInit(): Promise<void> {
    const saved = await this.read();
    this.romScanDirs = savedScanDirs(saved.romScanDirs);
    if (!saved.libraryDir) return;
    const next = path.resolve(saved.libraryDir);
    this.savedLibraryDir = next;
    if (next === this.storage.libraryDirectory()) return;
    try {
      await fs.mkdir(next, { recursive: true });
      this.storage.useLibrary(next);
    } catch {
      throw new Error(`无法使用已保存的游戏仓库目录 ${next}`);
    }
  }

  current(): SettingsDto {
    return {
      libraryDir: this.storage.libraryDirectory(),
      defaultLibraryDir: this.defaultLibraryDir,
      romScanDirs: [...this.romScanDirs],
    };
  }

  scanDirs(): string[] {
    return [...this.romScanDirs];
  }

  /** 扫描期间占用游戏仓库目录，防止被迁移。返回释放函数。 */
  holdLibraryForScan(): () => void {
    if (this.relocating) {
      throw new ApiError(409, "LIBRARY_DIR_RELOCATING", "正在迁移游戏仓库目录，请稍后再扫描");
    }
    this.scanActive = true;
    return () => {
      this.scanActive = false;
    };
  }

  async update(input: {
    libraryDir?: string;
    romScanDirs?: string[];
  }): Promise<SettingsDto> {
    const previousLibrary = this.storage.libraryDirectory();
    const previousSavedLibrary = this.savedLibraryDir;
    const previousScanDirs = this.romScanDirs;
    let relocated = false;
    const nextScanDirs =
      input.romScanDirs !== undefined ? await assertScanDirs(input.romScanDirs) : undefined;

    if (input.libraryDir !== undefined) {
      const next = path.resolve(input.libraryDir);
      if (next !== previousLibrary) {
        if (this.scanActive) {
          throw new ApiError(409, "ROM_SCAN_JOB_ACTIVE", "正在扫描 ROM，请等扫描结束后再修改游戏仓库目录");
        }
        this.relocating = true;
      }
      try {
        await this.storage.relocateLibrary(next);
      } catch (error) {
        this.relocating = false;
        throw error;
      }
      relocated = next !== previousLibrary;
      this.savedLibraryDir = next;
    }

    if (nextScanDirs !== undefined) {
      this.romScanDirs = nextScanDirs;
    }

    try {
      await this.write({
        ...(this.savedLibraryDir ? { libraryDir: this.savedLibraryDir } : {}),
        romScanDirs: this.romScanDirs,
      });
    } catch (error) {
      this.savedLibraryDir = previousSavedLibrary;
      this.romScanDirs = previousScanDirs;
      if (relocated) await this.storage.relocateLibrary(previousLibrary);
      throw error;
    } finally {
      if (relocated) this.relocating = false;
    }
    return this.current();
  }

  private async read(): Promise<RuntimeSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, "utf8")) as RuntimeSettings;
      return raw && typeof raw === "object" ? raw : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new ApiError(500, "SETTINGS_UNREADABLE", "无法读取服务端目录设置");
    }
  }

  private async write(settings: RuntimeSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`);
    await fs.rename(temp, this.file);
  }
}

function savedScanDirs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) =>
    typeof item === "string" && item.trim() ? [path.resolve(item.trim())] : [],
  );
}

async function assertScanDirs(dirs: string[]): Promise<string[]> {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of dirs.entries()) {
    const value = raw.trim();
    if (!value || !path.isAbsolute(value)) {
      throw new ApiError(422, "ROM_SCAN_DIR_INVALID", "扫描目录必须是已经存在的绝对目录", {
        romScanDirs: { index, path: raw },
      });
    }
    const next = path.resolve(value);
    let stat;
    try {
      stat = await fs.stat(next);
    } catch {
      throw new ApiError(422, "ROM_SCAN_DIR_INVALID", "扫描目录必须是已经存在的绝对目录", {
        romScanDirs: { index, path: next },
      });
    }
    if (!stat.isDirectory()) {
      throw new ApiError(422, "ROM_SCAN_DIR_INVALID", "扫描目录必须是已经存在的绝对目录", {
        romScanDirs: { index, path: next },
      });
    }
    if (seen.has(next)) continue;
    seen.add(next);
    resolved.push(next);
  }
  return resolved;
}

@Controller("settings")
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get(): SettingsDto {
    return this.settings.current();
  }

  @Patch()
  async update(@Body() body: unknown): Promise<SettingsDto> {
    const input = parsePatch(updateSchema, body);
    return this.settings.update(input);
  }
}

@Module({
  controllers: [SettingsController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}

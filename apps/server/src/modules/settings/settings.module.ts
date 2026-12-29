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
import { parse, parsePatch } from "../../common/validation";
import { StorageService } from "../storage/storage.service";

const libraryDir = z
  .string()
  .trim()
  .min(1, "不能为空")
  .max(1000, "长度不能超过 1000 个字符")
  .refine((value) => !value.includes("\u0000"), "不能包含空字符")
  .refine((value) => path.isAbsolute(value), "游戏仓库目录必须是绝对路径");

const updateSchema = z.object({ libraryDir }).strict();

interface RuntimeSettings {
  libraryDir?: string;
}

@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly file: string;
  private readonly defaultLibraryDir: string;

  constructor(
    private readonly storage: StorageService,
    config: ConfigService,
  ) {
    this.file = path.resolve("data", "runtime-settings.json");
    this.defaultLibraryDir = path.resolve(config.getOrThrow<string>("storageLocalRoot"));
  }

  async onModuleInit(): Promise<void> {
    const saved = await this.read();
    if (!saved.libraryDir) return;
    const next = path.resolve(saved.libraryDir);
    if (next === this.storage.libraryDirectory()) return;
    try {
      await fs.mkdir(next, { recursive: true });
      this.storage.useLibrary(next);
    } catch {
      throw new Error(`无法使用已保存的游戏仓库目录 ${next}`);
    }
  }

  current(): { libraryDir: string; defaultLibraryDir: string } {
    return {
      libraryDir: this.storage.libraryDirectory(),
      defaultLibraryDir: this.defaultLibraryDir,
    };
  }

  async update(libraryDir: string): Promise<{ libraryDir: string; defaultLibraryDir: string }> {
    const next = path.resolve(libraryDir);
    const previous = this.storage.libraryDirectory();
    await this.storage.relocateLibrary(next);
    try {
      await this.write({ libraryDir: next });
    } catch (error) {
      await this.storage.relocateLibrary(previous);
      throw error;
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

@Controller("settings")
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get(): { libraryDir: string; defaultLibraryDir: string } {
    return this.settings.current();
  }

  @Patch()
  async update(@Body() body: unknown): Promise<{ libraryDir: string; defaultLibraryDir: string }> {
    parsePatch(updateSchema, body);
    const input = parse(updateSchema, body);
    return this.settings.update(input.libraryDir);
  }
}

@Module({
  controllers: [SettingsController],
  providers: [SettingsService],
})
export class SettingsModule {}

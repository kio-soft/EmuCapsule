import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { CloudLinkStorageService } from "../cloud-link/cloud-link-storage.service";
import { needsRomMigration, StorageService } from "../storage/storage.service";

/** 启动时把旧布局的 ROM 文件迁到 MD5 目录下并以 MD5 加扩展名命名。 */
@Injectable()
export class RomStorageMigrationService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RomStorageMigrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly cloudFiles: CloudLinkStorageService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const collected = await this.storage.migrateRomCatalog();
      if (collected > 0) this.logger.log(`已把 ${collected} 个 ROM 目录的分散记录合并到 roms.json`);
    } catch (error) {
      this.logger.error(`无法合并 ROM 目录记录: ${message(error)}`);
    }
    try {
      const rows = await this.prisma.rom.findMany({
        where: { storageKey: { startsWith: "roms/" } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          storageKey: true,
          fileName: true,
          size: true,
          crc32: true,
          md5: true,
          sha1: true,
          releases: { select: { release: { select: { title: true } } } },
        },
      });
      const legacy = new Map<string, (typeof rows)[number]>();
      for (const row of rows) {
        if (row.storageKey && needsRomMigration(row.storageKey, row.fileName) && !legacy.has(row.storageKey)) {
          legacy.set(row.storageKey, row);
        }
      }
      let migrated = 0;
      const moved = new Map<string, string>();
      for (const [key, row] of legacy) {
        try {
          const done = await this.prisma.write(async (tx) => {
            const next = await this.storage.migrateLegacyRom(key, row.fileName, {
              crc32: row.crc32 ?? undefined,
              md5: row.md5 ?? undefined,
              sha1: row.sha1 ?? undefined,
            });
            if (!next) return null;
            await tx.rom.updateMany({ where: { storageKey: key }, data: { storageKey: next } });
            return next;
          });
          if (done) {
            moved.set(key, done);
            migrated++;
          }
        } catch (error) {
          this.logger.error(`无法迁移 ROM 存储 ${key}: ${message(error)}`);
        }
      }
      if (migrated > 0) this.logger.log(`已迁移 ${migrated} 个 ROM 文件的存储位置`);

      const groups = new Map<string, Array<(typeof rows)[number]>>();
      for (const row of rows) {
        if (!row.storageKey) continue;
        const key = moved.get(row.storageKey) ?? row.storageKey;
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
      }
      try {
        await this.storage.recordRomCatalog(
          [...groups.entries()].map(([key, group]) => {
            const first = group[0]!;
            const extension = /\.[A-Za-z0-9]{1,10}$/.exec(first.fileName)?.[0] ?? "";
            const fileNames = [
              ...group.map((row) => row.fileName),
              ...group.flatMap((row) =>
                row.releases.map((link) =>
                  extension && !link.release.title.toLowerCase().endsWith(extension.toLowerCase())
                    ? `${link.release.title}${extension}`
                    : link.release.title,
                ),
              ),
            ];
            return {
              key,
              fileNames,
              known: {
                size: Number(first.size),
                crc32: first.crc32 ?? undefined,
                md5: first.md5 ?? undefined,
                sha1: first.sha1 ?? undefined,
              },
            };
          }),
        );
      } catch (error) {
        this.logger.error(`无法记录 ROM 文件名: ${message(error)}`);
      }
    } catch (error) {
      this.logger.warn(`跳过 ROM 存储迁移: ${message(error)}`);
    }
    try {
      await this.cloudFiles.syncAll();
    } catch (error) {
      this.logger.error(`无法保存 ROM 网盘链接: ${message(error)}`);
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

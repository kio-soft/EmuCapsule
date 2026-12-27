import { Injectable, Logger } from "@nestjs/common";
import type { Tx } from "../../prisma/prisma.service";
import { StorageService } from "./storage.service";

@Injectable()
export class StorageCleanupService {
  private readonly logger = new Logger(StorageCleanupService.name);

  constructor(private readonly storage: StorageService) {}

  /** 在写事务内调用；数据库记录删除后，没有其他引用才删除字节。 */
  async release(
    tx: Tx,
    keys: Array<string | null | undefined>,
  ): Promise<void> {
    const unique = [...new Set(keys.filter((key): key is string => Boolean(key)))];
    for (const key of unique) {
      const [roms, media] = await Promise.all([
        tx.rom.count({ where: { storageKey: key } }),
        tx.mediaAsset.count({ where: { storageKey: key } }),
      ]);
      if (roms === 0 && media === 0) {
        try {
          await this.storage.delete(key);
        } catch (error) {
          // 保留孤立文件不会破坏数据库；记录错误供操作者处理。
          this.logger.error(
            `无法删除存储对象 ${key}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }
}

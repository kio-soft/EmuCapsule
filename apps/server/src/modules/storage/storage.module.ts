import { Global, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { LocalStorageService } from "./local-storage.service";
import { StorageCleanupService } from "./storage-cleanup.service";
import { StorageService } from "./storage.service";
import { UploadInterceptor } from "./upload.interceptor";

@Global()
@Module({
  providers: [
    {
      provide: StorageService,
      inject: [ConfigService],
      useFactory: (config: ConfigService): StorageService => {
        const driver = config.getOrThrow<string>("storageDriver");
        if (driver === "local") {
          return new LocalStorageService(
            config.getOrThrow<string>("storageLocalRoot"),
          );
        }
        throw new Error(
          `STORAGE_DRIVER=${driver} 尚未实现，第一期只支持 local`,
        );
      },
    },
    StorageCleanupService,
    UploadInterceptor,
  ],
  exports: [StorageService, StorageCleanupService, UploadInterceptor],
})
export class StorageModule {}

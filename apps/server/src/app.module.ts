import { Module } from "@nestjs/common";
import { RedisModule } from "./common/redis.service";
import { AppConfigModule } from "./config/config.module";
import { AuthModule } from "./modules/auth/auth.module";
import { AuthCoreModule } from "./modules/auth/auth.service";
import { CloudLinkModule } from "./modules/cloud-link/cloud-link.module";
import { DownloadModule } from "./modules/download/download.module";
import { GameModule } from "./modules/game/game.module";
import { MediaModule } from "./modules/media/media.module";
import { PlatformModule } from "./modules/platform/platform.module";
import { ReleaseModule } from "./modules/release/release.module";
import { RomModule } from "./modules/rom/rom.module";
import { ScrapeModule } from "./modules/scrape/scrape.module";
import { SettingsModule } from "./modules/settings/settings.module";
import { StorageModule } from "./modules/storage/storage.module";
import { SystemModule } from "./modules/system/system.module";
import { PrismaModule } from "./prisma/prisma.module";

@Module({
  imports: [
    AppConfigModule,
    PrismaModule,
    StorageModule,
    RedisModule,
    AuthCoreModule,
    AuthModule,
    SystemModule,
    PlatformModule,
    GameModule,
    ReleaseModule,
    RomModule,
    MediaModule,
    CloudLinkModule,
    ScrapeModule,
    SettingsModule,
    DownloadModule,
  ],
})
export class AppModule {}

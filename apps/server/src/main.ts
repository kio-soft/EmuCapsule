import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { ApiExceptionFilter } from "./common/errors";

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  const config = app.get(ConfigService);
  const prefix = config.getOrThrow<string>("apiPrefix");
  const port = config.getOrThrow<number>("port");
  const corsOrigins = config.getOrThrow<string[]>("corsOrigins");

  app.setGlobalPrefix(prefix);
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableCors({
    origin: corsOrigins,
    allowedHeaders: ["Authorization", "Content-Type", "Range", "If-Range"],
    exposedHeaders: [
      "Content-Length",
      "Content-Range",
      "Content-Disposition",
      "Accept-Ranges",
      "ETag",
      "X-Checksum-Crc32",
      "X-Checksum-Md5",
      "X-Checksum-Sha1",
    ],
  });
  app.enableShutdownHooks();

  await app.listen(port);
  Logger.log(`listening on http://127.0.0.1:${port}/${prefix}`, "Bootstrap");
}

void bootstrap();

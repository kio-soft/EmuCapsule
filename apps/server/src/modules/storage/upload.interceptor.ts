import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request, Response } from "express";
import multer from "multer";
import { finalize, type Observable } from "rxjs";
import { ApiError } from "../../common/errors";
import { StorageService, type StagedObject } from "./storage.service";

export interface UploadedFile {
  originalname: string;
  mimetype: string;
  staged?: StagedObject;
}

export function requireUpload(file: UploadedFile | undefined): UploadedFile & {
  staged: StagedObject;
} {
  if (!file?.staged) {
    throw new ApiError(400, "FILE_REQUIRED", "请上传文件", {
      file: "缺少 multipart 字段 file",
    });
  }
  return file as UploadedFile & { staged: StagedObject };
}

@Injectable()
export class UploadInterceptor implements NestInterceptor {
  constructor(
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const storage = this.storage;

    const engine: multer.StorageEngine = {
      _handleFile(_req, file, callback): void {
        storage.stage(file.stream).then(
          (staged) => {
            const info: Partial<Express.Multer.File> & { staged: StagedObject } = {
              size: staged.size,
              staged,
            };
            callback(null, info);
          },
          (error: unknown) => callback(error as Error),
        );
      },
      _removeFile(_req, file, callback): void {
        const staged = (file as UploadedFile).staged;
        if (!staged) {
          callback(null);
          return;
        }
        storage.discard(staged).then(
          () => callback(null),
          (error: unknown) => callback(error as Error),
        );
      },
    };

    const upload = multer({
      storage: engine,
      defParamCharset: "utf8",
      limits: {
        fileSize: this.config.getOrThrow<number>("maxUploadBytes"),
        files: 1,
        fields: 20,
        fieldSize: 100 * 1024,
        parts: 25,
      },
    }).single("file");

    try {
      await new Promise<void>((resolve, reject) => {
        upload(req, res, (error?: unknown) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } catch (error) {
      const staged = (req.file as UploadedFile | undefined)?.staged;
      if (staged) await storage.discard(staged).catch(() => undefined);
      if (error instanceof ApiError) throw error;
      if (error instanceof multer.MulterError) {
        if (error.code === "LIMIT_FILE_SIZE") {
          throw new ApiError(413, "PAYLOAD_TOO_LARGE", "上传文件超过大小限制");
        }
        throw new ApiError(400, "UPLOAD_INVALID", "上传内容不符合要求", {
          reason: error.code,
          ...(error.field ? { field: error.field } : {}),
        });
      }
      if (
        error &&
        typeof error === "object" &&
        "syscall" in error
      ) {
        throw error;
      }
      throw new ApiError(400, "UPLOAD_INVALID", "无法解析上传内容");
    }

    const cleanup = (): void => {
      const staged = (req.file as UploadedFile | undefined)?.staged;
      if (staged) void storage.discard(staged).catch(() => undefined);
    };

    // 控制器应在 finally 中清理；这里覆盖管道校验失败等情况。
    return next.handle().pipe(finalize(cleanup));
  }
}

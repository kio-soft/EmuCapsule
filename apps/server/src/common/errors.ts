import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { ApiErrorBody } from "@emucapsule/shared";
import type { Response } from "express";

export class ApiError extends HttpException {
  constructor(
    status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message, status);
  }
}

const NOT_FOUND: Record<string, string> = {
  PLATFORM: "找不到这个平台",
  GAME: "找不到这个游戏",
  RELEASE: "找不到这个发行",
  ROM: "找不到这个 ROM",
  ROM_SCAN_JOB: "找不到这个扫描任务",
  MEDIA: "找不到这个媒体资源",
  CLOUD_LINK: "找不到这个网盘链接",
  DOWNLOAD_TASK: "找不到这条下载登记",
  SCRAPE_JOB: "找不到这个刮削任务",
  SCRAPE_SOURCE: "找不到这个刮削来源",
  RELEASE_ROM: "这个发行没有关联该 ROM",
};

export function notFound(resource: string, id?: string): ApiError {
  return new ApiError(
    404,
    `${resource}_NOT_FOUND`,
    NOT_FOUND[resource] ?? "找不到请求的资源",
    id === undefined ? {} : { id },
  );
}

const HTTP_ERRORS: Record<number, [string, string]> = {
  400: ["BAD_REQUEST", "请求格式不正确"],
  401: ["UNAUTHORIZED", "请先登录或重新登录"],
  403: ["FORBIDDEN", "没有权限执行这个操作"],
  404: ["NOT_FOUND", "找不到请求的资源"],
  405: ["METHOD_NOT_ALLOWED", "不支持这个请求方法"],
  406: ["NOT_ACCEPTABLE", "无法按要求的格式返回内容"],
  409: ["CONFLICT", "资源状态冲突"],
  413: ["PAYLOAD_TOO_LARGE", "请求内容或上传文件过大"],
  415: ["UNSUPPORTED_MEDIA_TYPE", "不支持这个请求内容类型"],
  416: ["RANGE_NOT_SATISFIABLE", "请求的文件范围无效"],
  422: ["UNPROCESSABLE_ENTITY", "请求内容违反数据约束"],
  429: ["TOO_MANY_REQUESTS", "请求过于频繁"],
  500: ["INTERNAL_ERROR", "服务器内部错误"],
  501: ["NOT_IMPLEMENTED", "这个功能尚未实现"],
  503: ["SERVICE_UNAVAILABLE", "服务暂时不可用"],
};

function body(
  status: number,
  code?: string,
  message?: string,
  details: Record<string, unknown> = {},
): { status: number; body: ApiErrorBody } {
  const fallback = HTTP_ERRORS[status] ?? [
    status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST",
    status >= 500 ? "服务器内部错误" : "请求格式不正确",
  ];
  return {
    status,
    body: {
      error: {
        code: code ?? fallback[0],
        message: message ?? fallback[1],
        details,
      },
    },
  };
}

export function normalizeError(exception: unknown): {
  status: number;
  body: ApiErrorBody;
} {
  if (exception instanceof ApiError) {
    return body(
      exception.getStatus(),
      exception.code,
      exception.message,
      exception.details,
    );
  }
  if (exception instanceof HttpException) {
    return body(exception.getStatus());
  }
  if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    switch (exception.code) {
      case "P2002":
        return body(409, "RESOURCE_EXISTS", "相同的记录已经存在");
      case "P2003":
        return body(409, "RESOURCE_IN_USE", "记录仍被其他资源引用，或关联资源不存在");
      case "P2025":
        return body(404, "NOT_FOUND", "找不到请求的资源");
      case "P2000":
      case "P2006":
        return body(400, "VALIDATION_FAILED", "请求字段不符合要求");
      case "P2028":
      case "P2034":
        return body(409, "TRANSACTION_CONFLICT", "操作发生并发冲突，请重试");
      case "P1001":
      case "P1002":
      case "P1008":
      case "P1017":
        return body(503, "DATABASE_UNAVAILABLE", "数据库暂时不可用");
    }
  }
  if (exception instanceof Prisma.PrismaClientInitializationError) {
    return body(503, "DATABASE_UNAVAILABLE", "数据库暂时不可用");
  }
  if (exception && typeof exception === "object") {
    const err = exception as {
      name?: string;
      code?: string;
      status?: number;
      statusCode?: number;
      type?: string;
    };
    if (err.name === "MulterError") {
      if (err.code === "LIMIT_FILE_SIZE") {
        return body(413, "PAYLOAD_TOO_LARGE", "上传文件超过大小限制");
      }
      return body(400, "UPLOAD_INVALID", "上传内容不符合要求");
    }
    if (err.type === "entity.too.large") {
      return body(413);
    }
    if (err.type === "entity.parse.failed") {
      return body(400, "INVALID_JSON", "请求体不是有效的 JSON");
    }
    const status = err.status ?? err.statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return body(status);
    }
  }
  return body(500);
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const result = normalizeError(exception);
    if (result.status >= 500 && !(exception instanceof ApiError)) {
      this.logger.error(
        exception instanceof Error
          ? `${exception.name}: ${exception.message}`
          : "Unknown error",
      );
    }
    if (response.headersSent) {
      response.destroy();
      return;
    }
    for (const header of [
      "Content-Length",
      "Content-Disposition",
      "Content-Type",
      "X-Checksum-Crc32",
      "X-Checksum-Md5",
      "X-Checksum-Sha1",
    ]) {
      response.removeHeader(header);
    }
    response.status(result.status).json(result.body);
  }
}

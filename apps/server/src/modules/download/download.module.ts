import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  Param,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Paginated } from "@emucapsule/shared";
import type { Prisma } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import {
  contains,
  id,
  listQuery,
  paginated,
  parse,
  search,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService } from "../../prisma/prisma.service";
import { romHasFile } from "../rom/rom-file";
import { StorageService } from "../storage/storage.service";

const DOWNLOAD_STATUSES = ["pending", "link-only"] as const;

const createSchema = z
  .object({
    romId: id.optional(),
    releaseId: id.optional(),
  })
  .strict();

const include = {
  rom: true,
  release: {
    include: {
      cloudLinks: {
        where: { isPrimary: true },
        take: 1,
      },
    },
  },
} satisfies Prisma.DownloadTaskInclude;

type TaskRow = Prisma.DownloadTaskGetPayload<{ include: typeof include }>;

@Controller("download/tasks")
export class DownloadController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  private dto(task: TaskRow, detail = false): Record<string, unknown> {
    const prefix = this.config.getOrThrow<string>("apiPrefix");
    const base = {
      id: task.id,
      status: task.status,
      romId: task.romId,
      releaseId: task.releaseId,
      size: task.rom ? Number(task.rom.size) : null,
      sha1: task.rom?.sha1 ?? null,
      contentPath: task.romId
        ? `/${prefix}/roms/${encodeURIComponent(task.romId)}/content`
        : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
    if (!detail) return base;
    if (task.rom) {
      return {
        ...base,
        fileName: task.rom.fileName,
        crc32: task.rom.crc32,
        md5: task.rom.md5,
      };
    }
    return {
      ...base,
      primaryCloudLink: task.release?.cloudLinks[0] ?? null,
    };
  }

  @Post()
  async create(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Record<string, unknown>> {
    const input = parse(createSchema, body);
    if ((input.romId === undefined) === (input.releaseId === undefined)) {
      throw new ApiError(
        400,
        "VALIDATION_FAILED",
        "必须且只能提供 romId 或 releaseId 中的一个",
      );
    }
    const result = await this.prisma.write(async (tx) => {
      if (input.romId !== undefined) {
        const rom = await tx.rom.findUnique({ where: { id: input.romId } });
        if (!rom) throw notFound("ROM", input.romId);
        const existing = await tx.downloadTask.findUnique({
          where: { romId: rom.id },
          include,
        });
        if (existing) return { task: existing, duplicate: true };
        if (!(await romHasFile(this.storage, rom))) {
          throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
        }
        const task = await tx.downloadTask.create({
          data: { romId: rom.id, status: "pending" },
          include,
        });
        return { task, duplicate: false };
      }
      const releaseId = input.releaseId!;
      if (!(await tx.release.findUnique({ where: { id: releaseId } }))) {
        throw notFound("RELEASE", releaseId);
      }
      const existing = await tx.downloadTask.findUnique({
        where: { releaseId },
        include,
      });
      if (existing) return { task: existing, duplicate: true };
      const task = await tx.downloadTask.create({
        data: { releaseId, status: "link-only" },
        include,
      });
      return { task, duplicate: false };
    });
    if (result.duplicate) {
      res.status(200);
      return { ...this.dto(result.task), deduplicated: true };
    }
    res.status(201);
    return this.dto(result.task);
  }

  @Get()
  async list(
    @Query() query: QueryParams,
  ): Promise<Paginated<Record<string, unknown>>> {
    const { filters, page } = listQuery(query, {
      status: vocabulary("status", DOWNLOAD_STATUSES).optional(),
      romId: id.optional(),
      releaseId: id.optional(),
      q: search,
    });
    const where: Prisma.DownloadTaskWhereInput = {
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.romId ? { romId: filters.romId } : {}),
      ...(filters.releaseId ? { releaseId: filters.releaseId } : {}),
      ...(filters.q
        ? {
            OR: [
              { rom: { fileName: contains(filters.q) } },
              { release: { title: contains(filters.q) } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.downloadTask.findMany({
        where,
        include,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.downloadTask.count({ where }),
    ]);
    return paginated(rows.map((row) => this.dto(row)), total, page);
  }

  @Get(":id")
  async get(@Param("id") taskId: string): Promise<Record<string, unknown>> {
    const task = await this.prisma.downloadTask.findUnique({
      where: { id: taskId },
      include,
    });
    if (!task) throw notFound("DOWNLOAD_TASK", taskId);
    return this.dto(task, true);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") taskId: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const result = await tx.downloadTask.deleteMany({ where: { id: taskId } });
      if (result.count === 0) throw notFound("DOWNLOAD_TASK", taskId);
    });
  }
}

@Module({ controllers: [DownloadController] })
export class DownloadModule {}

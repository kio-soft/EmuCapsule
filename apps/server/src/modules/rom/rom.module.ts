import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile as NestUploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { DirectDownloadDto, Paginated } from "@emucapsule/shared";
import type { Prisma, Rom } from "@prisma/client";
import type { Request, Response } from "express";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import { sendFile } from "../../common/file-response";
import {
  contains,
  id,
  listQuery,
  nullableText,
  paginated,
  parse,
  parsePatch,
  requiredText,
  search,
  serialize,
  text,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService } from "../../prisma/prisma.service";
import {
  AuthService,
  CurrentAuth,
  SignedRom,
  type AuthIdentity,
} from "../auth/auth.service";
import { requirePlatform } from "../game/game.module";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { StorageService, type StoredObject } from "../storage/storage.service";
import {
  requireUpload,
  UploadInterceptor,
  type UploadedFile,
} from "../storage/upload.interceptor";

export const fileNameSchema = requiredText.refine(
  (value) =>
    value !== "." &&
    value !== ".." &&
    !/[\\/\u0000-\u001f\u007f]/.test(value),
  "文件名不能包含路径分隔符或控制字符",
);

const uploadSchema = z
  .object({
    platformId: id,
    fileName: fileNameSchema.optional(),
    notes: text.optional(),
  })
  .strict();

const updateSchema = z
  .object({
    fileName: fileNameSchema.optional(),
    notes: nullableText,
  })
  .strict();

const sha1Schema = z
  .string()
  .regex(/^[a-fA-F0-9]{40}$/, "必须是 40 位十六进制 SHA-1")
  .transform((value) => value.toLowerCase());

const crc32Schema = z
  .string()
  .regex(/^[a-fA-F0-9]{8}$/, "必须是 8 位十六进制 CRC32")
  .transform((value) => value.toLowerCase());

type RomDto = Omit<Rom, "size"> & { size: number };

export function checksumHeaders(rom: {
  crc32: string | null;
  md5: string | null;
  sha1: string | null;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rom.crc32) headers["X-Checksum-Crc32"] = rom.crc32;
  if (rom.md5) headers["X-Checksum-Md5"] = rom.md5;
  if (rom.sha1) headers["X-Checksum-Sha1"] = rom.sha1;
  return headers;
}

@Controller("roms")
export class RomController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly cleanup: StorageCleanupService,
    private readonly auth: AuthService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams): Promise<
    Paginated<{
      id: string;
      platformId: string;
      fileName: string;
      size: number;
      sha1: string | null;
      crc32: string | null;
    }>
  > {
    const { filters, page } = listQuery(query, {
      q: search,
      platformId: id.optional(),
      sha1: sha1Schema.optional(),
      crc32: crc32Schema.optional(),
      gameId: id.optional(),
      releaseId: id.optional(),
    });
    const where: Prisma.RomWhereInput = {
      ...(filters.platformId ? { platformId: filters.platformId } : {}),
      ...(filters.sha1 ? { sha1: filters.sha1 } : {}),
      ...(filters.crc32 ? { crc32: filters.crc32 } : {}),
      ...(filters.q
        ? {
            OR: [
              { fileName: contains(filters.q) },
              { notes: contains(filters.q) },
            ],
          }
        : {}),
      ...(filters.gameId || filters.releaseId
        ? {
            releases: {
              some: {
                ...(filters.releaseId ? { releaseId: filters.releaseId } : {}),
                ...(filters.gameId
                  ? { release: { gameId: filters.gameId } }
                  : {}),
              },
            },
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.rom.findMany({
        where,
        orderBy: [{ fileName: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
        select: {
          id: true,
          platformId: true,
          fileName: true,
          size: true,
          sha1: true,
          crc32: true,
        },
      }),
      this.prisma.rom.count({ where }),
    ]);
    return paginated(rows.map(serialize), total, page);
  }

  @Post()
  @UseInterceptors(UploadInterceptor)
  async create(
    @NestUploadedFile() uploaded: UploadedFile | undefined,
    @Body() body: unknown,
  ): Promise<RomDto & { deduplicated: boolean }> {
    const file = requireUpload(uploaded);
    const staged = file.staged;
    let stored: StoredObject | undefined;
    try {
      const input = parse(uploadSchema, body);
      const original = file.originalname.split(/[\\/]/).pop() ?? "";
      const fileName = input.fileName ?? parseFileName(original);
      return await this.prisma.write(async (tx) => {
        await requirePlatform(tx, input.platformId);
        stored = await this.storage.commit(staged, "roms");
        const rom = await tx.rom.create({
          data: {
            platformId: input.platformId,
            fileName,
            notes: input.notes,
            size: BigInt(staged.size),
            crc32: staged.crc32,
            md5: staged.md5,
            sha1: staged.sha1,
            storageKey: stored.storageKey,
          },
        });
        return { ...serialize(rom), deduplicated: stored.deduplicated };
      });
    } catch (error) {
      if (stored) {
        const key = stored.storageKey;
        await this.prisma
          .write((tx) => this.cleanup.release(tx, [key]))
          .catch(() => undefined);
      }
      throw error;
    } finally {
      await this.storage.discard(staged);
    }
  }

  @Get(":id")
  async get(@Param("id") id: string): Promise<Record<string, unknown>> {
    const rom = await this.prisma.rom.findUnique({
      where: { id },
      include: {
        releases: {
          include: { release: true },
          orderBy: [{ discNumber: { sort: "asc", nulls: "last" } }, { sortOrder: "asc" }],
        },
        cloudLinks: {
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!rom) throw notFound("ROM", id);
    const { releases, cloudLinks, ...fields } = rom;
    return {
      ...serialize(fields),
      releases: releases.map((link) => ({
        id: link.release.id,
        gameId: link.release.gameId,
        title: link.release.title,
        region: link.release.region,
        variantType: link.release.variantType,
        discNumber: link.discNumber,
        sortOrder: link.sortOrder,
      })),
      cloudLinks,
    };
  }

  @Patch(":id")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<RomDto> {
    const input = parsePatch(updateSchema, body);
    return this.prisma.write(async (tx) => {
      if (!(await tx.rom.findUnique({ where: { id } }))) {
        throw notFound("ROM", id);
      }
      return serialize(await tx.rom.update({ where: { id }, data: input }));
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const rom = await tx.rom.findUnique({
        where: { id },
        include: { media: { select: { storageKey: true } } },
      });
      if (!rom) throw notFound("ROM", id);
      await tx.rom.delete({ where: { id } });
      await this.cleanup.release(tx, [
        rom.storageKey,
        ...rom.media.map((media) => media.storageKey),
      ]);
    });
  }

  private async find(id: string): Promise<Rom> {
    const rom = await this.prisma.rom.findUnique({ where: { id } });
    if (!rom) throw notFound("ROM", id);
    return rom;
  }

  @Get(":id/content")
  @SignedRom()
  async content(
    @Param("id") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const rom = await this.find(id);
    await sendFile(this.storage, req, res, {
      storageKey: rom.storageKey,
      fileName: rom.fileName,
      contentType: "application/octet-stream",
      disposition: "attachment",
      ...(rom.sha1 ? { etag: `"${rom.sha1}"` } : {}),
      headers: checksumHeaders(rom),
    });
  }

  @Get(":id/checksums")
  async checksums(@Param("id") id: string): Promise<Record<string, unknown>> {
    const rom = await this.find(id);
    return {
      id: rom.id,
      fileName: rom.fileName,
      size: Number(rom.size),
      crc32: rom.crc32,
      md5: rom.md5,
      sha1: rom.sha1,
    };
  }

  @Get(":id/download-url")
  async downloadUrl(
    @Param("id") id: string,
    @CurrentAuth() identity: AuthIdentity,
    @Req() req: Request,
  ): Promise<DirectDownloadDto> {
    const rom = await this.find(id);
    if (!rom.storageKey || !(await this.storage.exists(rom.storageKey))) {
      throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
    }
    const signed = this.auth.signDownload(rom.id, identity);
    const prefix = this.config.getOrThrow<string>("apiPrefix");
    return {
      url: `${req.protocol}://${req.get("host") ?? "localhost"}${signed.path}`,
      contentPath: `/${prefix}/roms/${encodeURIComponent(rom.id)}/content`,
      expiresAt: signed.expiresAt,
      fileName: rom.fileName,
      size: Number(rom.size),
      crc32: rom.crc32,
      md5: rom.md5,
      sha1: rom.sha1,
    };
  }
}

function parseFileName(value: string): string {
  return parse(z.object({ fileName: fileNameSchema }), { fileName: value }).fileName;
}

@Module({ controllers: [RomController] })
export class RomModule {}

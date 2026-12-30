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
import {
  isArchiveExtension,
  MAX_ROM_EXTENSIONS,
  normalizeRomExtension,
  type DirectDownloadDto,
  type Paginated,
  type RomScanJob,
} from "@emucapsule/shared";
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
  queryBoolean,
  requiredText,
  search,
  serialize,
  slice,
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
import { CloudLinkStorageService } from "../cloud-link/cloud-link-storage.service";
import {
  cloudLinkCreateSchema,
  createOwnedCloudLink,
} from "../cloud-link/cloud-link.create";
import { CloudLinkModule } from "../cloud-link/cloud-link.module";
import { deleteUnattachedDuplicates, requirePlatform } from "../game/game.module";
import { SettingsModule } from "../settings/settings.module";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { StorageService, type StoredObject } from "../storage/storage.service";
import { openRomFile, romFileNames, romHasFile } from "./rom-file";
import { filterRomGroups, groupRoms, mapLimited } from "./rom-groups";
import {
  requireUpload,
  UploadInterceptor,
  type UploadedFile,
} from "../storage/upload.interceptor";
import { RomScanImportService } from "./rom-scan-import.service";
import { RomScanJobService } from "./rom-scan-job.service";
import { RomStorageMigrationService } from "./rom-storage-migration.service";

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

const romExtensionSchema = z
  .string()
  .max(100)
  .transform((value, context) => {
    const extension = normalizeRomExtension(value);
    if (!extension) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "扩展名格式无效" });
      return z.NEVER;
    }
    if (isArchiveExtension(extension)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "请填写压缩包内 ROM 文件的扩展名",
      });
      return z.NEVER;
    }
    return extension;
  });

const importScanSchema = z
  .object({
    platformId: id,
    extensions: z
      .array(romExtensionSchema)
      .min(1)
      .max(MAX_ROM_EXTENSIONS)
      .transform((values) => [...new Set(values)]),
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

const md5Schema = z
  .string()
  .regex(/^[a-fA-F0-9]{32}$/, "必须是 32 位十六进制 MD5")
  .transform((value) => value.toLowerCase());

const optionalChecksum = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (value) => (value === "" || value === null ? undefined : value),
    schema.optional(),
  );

const externalSchema = z
  .object({
    platformId: id,
    fileName: fileNameSchema,
    notes: text.optional(),
    size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    crc32: optionalChecksum(crc32Schema),
    md5: optionalChecksum(md5Schema),
    sha1: optionalChecksum(sha1Schema),
  })
  .merge(cloudLinkCreateSchema.omit({ isPrimary: true }))
  .strict();

type RomDto = Omit<Rom, "size"> & { size: number };

const romListSelect = {
  id: true,
  platformId: true,
  fileName: true,
  size: true,
  md5: true,
  sha1: true,
  crc32: true,
  storageKey: true,
} satisfies Prisma.RomSelect;

type RomListRow = Prisma.RomGetPayload<{ select: typeof romListSelect }>;

type RomListItem = Omit<RomListRow, "size" | "storageKey"> & {
  size: number;
  fileNames: string[];
  hasFile: boolean;
};

/** 同时检查的文件数。 */
const FILE_CHECK_CONCURRENCY = 8;
/** 单次按 id 查询的数量上限。 */
const ID_BATCH = 5000;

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
    private readonly cloudFiles: CloudLinkStorageService,
    private readonly scanJobs: RomScanJobService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams): Promise<Paginated<RomListItem>> {
    const { filters, page } = listQuery(query, {
      q: search,
      platformId: id.optional(),
      sha1: sha1Schema.optional(),
      crc32: crc32Schema.optional(),
      gameId: id.optional(),
      releaseId: id.optional(),
      unattached: queryBoolean.optional(),
    });
    if (filters.unattached && (filters.gameId || filters.releaseId)) {
      throw new ApiError(400, "VALIDATION_FAILED", "请求字段不符合要求", {
        unattached: "不能与 gameId 或 releaseId 同时使用",
      });
    }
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
      ...(filters.unattached ? { releases: { none: {} } } : {}),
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
        select: romListSelect,
      }),
      this.prisma.rom.count({ where }),
    ]);
    const items = await mapLimited(rows, FILE_CHECK_CONCURRENCY, (row) => this.listItem(row));
    return paginated(items, total, page);
  }

  /** 未关联 ROM 按同平台、相同 SHA-1 分组后分页。只检查当前页的文件。 */
  @Get("unattached-groups")
  async unattachedGroups(
    @Query() query: QueryParams,
  ): Promise<Paginated<{ key: string; roms: RomListItem[] }>> {
    const { filters, page } = listQuery(query, { q: search });
    const rows = await this.prisma.rom.findMany({
      where: { releases: { none: {} } },
      orderBy: [{ fileName: "asc" }, { id: "asc" }],
      select: romListSelect,
    });
    let groups = groupRoms(rows);
    if (filters.q) {
      const aliasMatches = new Set(await this.storage.findRomMd5sByFileName(filters.q));
      groups = filterRomGroups(groups, filters.q, aliasMatches);
    }
    const current = slice(groups, page);
    const items = await mapLimited(
      current.data.flatMap((group) => group.roms),
      FILE_CHECK_CONCURRENCY,
      (row) => this.listItem(row),
    );
    const byId = new Map(items.map((item) => [item.id, item]));
    return paginated(
      current.data.map((group) => ({
        key: group.key,
        roms: group.roms.map((row) => byId.get(row.id)!),
      })),
      current.meta.total,
      page,
    );
  }

  private async listItem({ storageKey, ...row }: RomListRow): Promise<RomListItem> {
    return {
      ...serialize(row),
      fileNames: await romFileNames(this.storage, { ...row, storageKey }),
      hasFile: await romHasFile(this.storage, { storageKey, md5: row.md5 }),
    };
  }

  @Post("import-scan")
  @HttpCode(202)
  importScan(@Body() body: unknown): Promise<RomScanJob> {
    const input = parse(importScanSchema, body);
    return this.scanJobs.start(input.platformId, input.extensions);
  }

  @Get("import-scan/jobs")
  listScanJobs(@Query() query: QueryParams): Paginated<RomScanJob> {
    const { page } = listQuery(query, {});
    return slice(this.scanJobs.list(), page);
  }

  @Get("import-scan/jobs/:jobId")
  getScanJob(@Param("jobId") jobId: string): RomScanJob {
    return this.scanJobs.get(jobId);
  }

  /** 该任务新建、目前仍未关联的 ROM。只读数据库，不检查文件。 */
  @Get("import-scan/jobs/:jobId/unattached-roms")
  async unattachedScanRoms(
    @Param("jobId") jobId: string,
  ): Promise<{ data: Array<{ id: string; fileName: string }> }> {
    const ids = this.scanJobs.get(jobId).createdRomIds;
    const data: Array<{ id: string; fileName: string }> = [];
    for (let start = 0; start < ids.length; start += ID_BATCH) {
      data.push(
        ...(await this.prisma.rom.findMany({
          where: { id: { in: ids.slice(start, start + ID_BATCH) }, releases: { none: {} } },
          orderBy: [{ fileName: "asc" }, { id: "asc" }],
          select: { id: true, fileName: true },
        })),
      );
    }
    if (ids.length > ID_BATCH) {
      data.sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id.localeCompare(b.id));
    }
    return { data };
  }

  @Post("import-scan/jobs/:jobId/cancel")
  @HttpCode(200)
  cancelScanJob(@Param("jobId") jobId: string): RomScanJob {
    return this.scanJobs.cancel(jobId);
  }

  @Post("scan")
  @HttpCode(200)
  async scan(): Promise<{
    scanned: number;
    missing: Array<{
      id: string;
      platformId: string;
      platformName: string;
      fileName: string;
      fileNames: string[];
      size: number;
      md5: string | null;
      sha1: string | null;
      crc32: string | null;
      storageKey: string | null;
      releases: Array<{
        id: string;
        gameId: string;
        gameTitle: string;
        title: string;
        region: string;
        variantType: string;
      }>;
    }>;
  }> {
    const present = new Set(await this.storage.listRomFiles());
    const rows = await this.prisma.rom.findMany({
      where: {
        OR: [{ storageKey: { not: null } }, { storageKey: null, md5: { not: null } }],
      },
      orderBy: [{ fileName: "asc" }, { id: "asc" }],
      include: {
        platform: { select: { name: true } },
        releases: {
          include: {
            release: {
              select: {
                id: true,
                gameId: true,
                title: true,
                region: true,
                variantType: true,
                game: { select: { title: true } },
              },
            },
          },
          orderBy: [{ discNumber: { sort: "asc", nulls: "last" } }, { sortOrder: "asc" }],
        },
      },
    });
    const missing = [];
    let scanned = 0;
    for (const rom of rows) {
      if (rom.storageKey) {
        scanned += 1;
        if (present.has(rom.storageKey) || (await this.storage.exists(rom.storageKey))) continue;
      } else {
        if (!rom.md5) continue;
        const paths = await this.storage.readRomPaths(rom.md5);
        if (paths.length === 0) continue;
        scanned += 1;
        if (await this.storage.hasExistingRomPath(rom.md5)) continue;
      }
      missing.push({
        id: rom.id,
        platformId: rom.platformId,
        platformName: rom.platform.name,
        fileName: rom.fileName,
        fileNames: await romFileNames(this.storage, rom),
        size: Number(rom.size),
        md5: rom.md5,
        sha1: rom.sha1,
        crc32: rom.crc32,
        storageKey: rom.storageKey,
        releases: rom.releases.map((link) => ({
          id: link.release.id,
          gameId: link.release.gameId,
          gameTitle: link.release.game.title,
          title: link.release.title,
          region: link.release.region,
          variantType: link.release.variantType,
        })),
      });
    }
    return { scanned, missing };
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
      const created = await this.prisma.write(async (tx) => {
        await requirePlatform(tx, input.platformId);
        stored = await this.storage.commit(staged, "roms", fileName);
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
      if (stored) await this.cloudFiles.syncStorageKey(stored.storageKey);
      return created;
    } catch (error) {
      if (stored && !(await this.prisma.rom.count({ where: { storageKey: stored.storageKey } }))) {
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

  @Post("external")
  async createExternal(@Body() body: unknown): Promise<
    RomDto & {
      hasFile: false;
      fileNames: string[];
      cloudLink: unknown;
    }
  > {
    const input = parse(externalSchema, body);
    const created = await this.prisma.write(async (tx) => {
      await requirePlatform(tx, input.platformId);
      const rom = await tx.rom.create({
        data: {
          platformId: input.platformId,
          fileName: input.fileName,
          notes: input.notes,
          size: BigInt(input.size ?? 0),
          crc32: input.crc32,
          md5: input.md5,
          sha1: input.sha1,
        },
      });
      const { link } = await createOwnedCloudLink(tx, "rom", rom.id, {
        provider: input.provider,
        url: input.url,
        password: input.password,
        note: input.note,
      });
      return {
        ...serialize(rom),
        hasFile: false as const,
        fileNames: [rom.fileName],
        cloudLink: link,
      };
    });
    await this.cloudFiles.syncRom(created.id);
    return created;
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
      const rom = await tx.rom.update({ where: { id }, data: input });
      if (input.fileName) {
        await this.recordCatalogFileName(rom);
      }
      return serialize(rom);
    });
  }

  @Post(":id/file-names")
  async addFileName(@Param("id") id: string, @Body() body: unknown): Promise<{ fileNames: string[] }> {
    const { fileName } = parse(z.object({ fileName: fileNameSchema }).strict(), body);
    return this.prisma.write(async (tx) => {
      const rom = await tx.rom.findUnique({ where: { id } });
      if (!rom) throw notFound("ROM", id);
      if (!(await this.canUpdateCatalog(rom))) {
        throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
      }
      const recorded = rom.md5
        ? await this.storage.readRomFileNamesByMd5(rom.md5)
        : rom.storageKey
          ? await this.storage.readRomFileNames(rom.storageKey)
          : [];
      if (rom.fileName === fileName || recorded.includes(fileName)) {
        throw new ApiError(409, "ROM_FILE_NAME_EXISTS", "这个文件名已经存在", { fileName });
      }
      await this.recordCatalogFileNames(rom, [rom.fileName, fileName]);
      return {
        fileNames: rom.md5
          ? await this.storage.readRomFileNamesByMd5(rom.md5)
          : await this.storage.readRomFileNames(rom.storageKey!),
      };
    });
  }

  @Delete(":id/file-names")
  @HttpCode(204)
  async removeFileName(@Param("id") id: string, @Query() query: QueryParams): Promise<void> {
    const { fileName } = parse(z.object({ fileName: fileNameSchema }).strict(), query);
    await this.prisma.write(async (tx) => {
      const rom = await tx.rom.findUnique({ where: { id } });
      if (!rom) throw notFound("ROM", id);
      const siblings = await tx.rom.findMany({
        where: rom.storageKey
          ? { storageKey: rom.storageKey }
          : rom.md5
            ? { md5: rom.md5 }
            : { id: rom.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, fileName: true },
      });
      const recorded = rom.md5
        ? await this.storage.readRomFileNamesByMd5(rom.md5)
        : rom.storageKey
          ? await this.storage.readRomFileNames(rom.storageKey)
          : [];
      const all = [...new Set([rom.fileName, ...recorded, ...siblings.map((s) => s.fileName)])];
      if (!all.includes(fileName)) {
        throw new ApiError(404, "ROM_FILE_NAME_NOT_FOUND", "找不到这个文件名", { fileName });
      }
      const replacement = all.find((name) => name !== fileName);
      if (!replacement) {
        throw new ApiError(409, "ROM_LAST_FILE_NAME", "至少需要保留一个文件名");
      }
      const affected = siblings.filter((s) => s.fileName === fileName).map((s) => s.id);
      if (affected.length > 0) {
        await tx.rom.updateMany({
          where: { id: { in: affected } },
          data: { fileName: replacement },
        });
      }
      if (rom.md5) await this.storage.removeRomFileNameByMd5(rom.md5, fileName);
      else if (rom.storageKey) await this.storage.removeRomFileName(rom.storageKey, fileName);
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    const deleted = await this.prisma.write(async (tx) => {
      const rom = await tx.rom.findUnique({
        where: { id },
        include: { media: { select: { storageKey: true } } },
      });
      if (!rom) throw notFound("ROM", id);
      await tx.rom.delete({ where: { id } });
      await deleteUnattachedDuplicates(tx, [rom.storageKey]);
      await this.cleanup.release(tx, [
        rom.storageKey,
        ...rom.media.map((media) => media.storageKey),
      ]);
      return { storageKey: rom.storageKey, md5: rom.md5 };
    });
    if (deleted.md5 && (await this.prisma.rom.count({ where: { md5: deleted.md5 } })) === 0) {
      await this.storage.removeRomPaths(deleted.md5);
    }
    if (deleted.storageKey) await this.cloudFiles.syncStorageKey(deleted.storageKey);
    else if (deleted.md5) {
      const remaining = await this.prisma.rom.findFirst({
        where: { md5: deleted.md5 },
        select: { id: true },
      });
      if (remaining) await this.cloudFiles.syncRom(remaining.id);
    }
  }

  private async find(id: string): Promise<Rom> {
    const rom = await this.prisma.rom.findUnique({ where: { id } });
    if (!rom) throw notFound("ROM", id);
    return rom;
  }

  private catalogKnown(rom: CatalogRom): {
    size: number;
    crc32?: string;
    md5?: string;
    sha1?: string;
  } {
    return {
      size: Number(rom.size),
      crc32: rom.crc32 ?? undefined,
      md5: rom.md5 ?? undefined,
      sha1: rom.sha1 ?? undefined,
    };
  }

  private async canUpdateCatalog(rom: CatalogRom): Promise<boolean> {
    if (rom.storageKey && (await this.storage.exists(rom.storageKey))) return true;
    if (!rom.md5) return false;
    return (await this.storage.hasRomCatalog(rom.md5)) || (await this.storage.hasExistingRomPath(rom.md5));
  }

  private async recordCatalogFileName(rom: CatalogRom): Promise<void> {
    await this.recordCatalogFileNames(rom, [rom.fileName]);
  }

  private async recordCatalogFileNames(rom: CatalogRom, fileNames: string[]): Promise<void> {
    if (rom.md5) {
      await this.storage.recordRomFileNamesByMd5(rom.md5, fileNames, this.catalogKnown(rom));
      return;
    }
    if (rom.storageKey) {
      await this.storage.recordRomFileNames(rom.storageKey, fileNames, this.catalogKnown(rom));
    }
  }

  @Get(":id/content")
  @SignedRom()
  async content(
    @Param("id") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const rom = await this.find(id);
    const opened = await openRomFile(this.storage, rom);
    if (!opened) {
      throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
    }
    await sendFile(this.storage, req, res, {
      opened,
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
    if (!(await romHasFile(this.storage, rom))) {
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

type CatalogRom = {
  storageKey: string | null;
  md5: string | null;
  size: bigint;
  crc32: string | null;
  sha1: string | null;
  fileName: string;
};

@Module({
  imports: [CloudLinkModule, SettingsModule],
  controllers: [RomController],
  providers: [RomStorageMigrationService, RomScanImportService, RomScanJobService],
})
export class RomModule {}

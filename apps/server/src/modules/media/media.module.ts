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
import {
  MEDIA_OWNER_TYPES,
  MEDIA_STATUSES,
  MEDIA_TYPES,
  REGIONS,
  SCRAPE_SOURCES,
  UPLOAD_SOURCE,
  type MediaOwnerType,
  type Paginated,
} from "@emucapsule/shared";
import type { MediaAsset, Prisma } from "@prisma/client";
import type { Request, Response } from "express";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import { sendFile } from "../../common/file-response";
import {
  contains,
  id,
  listQuery,
  paginated,
  parse,
  parsePatch,
  search,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService, type Tx } from "../../prisma/prisma.service";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { StorageService, type StoredObject } from "../storage/storage.service";
import {
  requireUpload,
  UploadInterceptor,
  type UploadedFile,
} from "../storage/upload.interceptor";
import { inspectMedia, type MediaInfo } from "./media-info";

const ownerType = vocabulary("ownerType", MEDIA_OWNER_TYPES);
const mediaType = vocabulary("mediaType", MEDIA_TYPES, "MEDIA_TYPE_UNKNOWN");
const region = vocabulary("region", REGIONS, "REGION_UNKNOWN");
const sources = [...SCRAPE_SOURCES, UPLOAD_SOURCE] as const;

const createSchema = z
  .object({
    ownerType,
    ownerId: id,
    mediaType,
    region: region.optional(),
  })
  .strict();

const updateSchema = z
  .object({
    ownerType: ownerType.optional(),
    ownerId: id.optional(),
    mediaType: mediaType.optional(),
    region: region.nullable().optional(),
  })
  .strict();

type Owner = {
  gameId: string | null;
  releaseId: string | null;
  romId: string | null;
};

async function resolveOwner(
  tx: Tx,
  type: MediaOwnerType,
  ownerId: string,
): Promise<Owner> {
  const owner: Owner = { gameId: null, releaseId: null, romId: null };
  if (type === "game") {
    if (!(await tx.game.findUnique({ where: { id: ownerId } }))) {
      throw notFound("GAME", ownerId);
    }
    owner.gameId = ownerId;
  } else if (type === "release") {
    if (!(await tx.release.findUnique({ where: { id: ownerId } }))) {
      throw notFound("RELEASE", ownerId);
    }
    owner.releaseId = ownerId;
  } else {
    if (!(await tx.rom.findUnique({ where: { id: ownerId } }))) {
      throw notFound("ROM", ownerId);
    }
    owner.romId = ownerId;
  }
  return owner;
}

async function ensureUnique(
  tx: Tx,
  data: Owner & { mediaType: string; region: string | null; source: string },
  excludeId?: string,
): Promise<void> {
  const existing = await tx.mediaAsset.findFirst({
    where: {
      gameId: data.gameId,
      releaseId: data.releaseId,
      romId: data.romId,
      mediaType: data.mediaType,
      region: data.region,
      source: data.source,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
  });
  if (existing) {
    throw new ApiError(
      409,
      "MEDIA_EXISTS",
      "这个归属下已经存在相同类型、地区和来源的媒体",
      { id: existing.id },
    );
  }
}

function dimension(value: number | null): number | null {
  return value !== null && value >= 0 && value <= 2_147_483_647 ? value : null;
}

type MediaView = Omit<MediaAsset, "size"> & { size: number | null };

function view(media: MediaAsset): MediaView {
  return { ...media, size: media.size === null ? null : Number(media.size) };
}

function storedFields(stored: StoredObject): {
  storageKey: string;
  status: string;
  checksum: string;
  crc32: string;
  md5: string;
  size: bigint;
  error: null;
} {
  return {
    storageKey: stored.storageKey,
    status: "stored",
    checksum: stored.sha1,
    crc32: stored.crc32,
    md5: stored.md5,
    size: BigInt(stored.size),
    error: null,
  };
}

function ownerFilter(type: MediaOwnerType, ownerId: string): Prisma.MediaAssetWhereInput {
  if (type === "game") return { gameId: ownerId };
  if (type === "release") return { releaseId: ownerId };
  return { romId: ownerId };
}

@Controller("media")
export class MediaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly cleanup: StorageCleanupService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams): Promise<Paginated<MediaView>> {
    if (
      query.ownerType === undefined ||
      query.ownerType === "" ||
      query.ownerId === undefined ||
      query.ownerId === ""
    ) {
      throw new ApiError(
        400,
        "MEDIA_OWNER_REQUIRED",
        "查询媒体时必须提供 ownerType 和 ownerId",
      );
    }
    const { filters, page } = listQuery(query, {
      ownerType,
      ownerId: id,
      mediaType: mediaType.optional(),
      region: region.optional(),
      source: vocabulary("source", sources).optional(),
      status: vocabulary("status", MEDIA_STATUSES).optional(),
      q: search,
    });
    const where: Prisma.MediaAssetWhereInput = {
      ...ownerFilter(filters.ownerType, filters.ownerId),
      ...(filters.mediaType ? { mediaType: filters.mediaType } : {}),
      ...(filters.region ? { region: filters.region } : {}),
      ...(filters.source ? { source: filters.source } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.q
        ? {
            OR: [
              { mediaType: contains(filters.q) },
              { source: contains(filters.q) },
              { sourceUrl: contains(filters.q) },
              { storageKey: contains(filters.q) },
            ],
          }
        : {}),
    };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.mediaAsset.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.mediaAsset.count({ where }),
    ]);
    return paginated(data.map(view), total, page);
  }

  @Post()
  @UseInterceptors(UploadInterceptor)
  async create(
    @NestUploadedFile() uploaded: UploadedFile | undefined,
    @Body() body: unknown,
  ): Promise<MediaView & { deduplicated: boolean }> {
    const file = requireUpload(uploaded);
    const staged = file.staged;
    let stored: StoredObject | undefined;
    try {
      const input = parse(createSchema, body);
      const info = inspectMedia(await this.storage.readStaged(staged, 1024 * 1024));
      return await this.prisma.write(async (tx) => {
        const owner = await resolveOwner(tx, input.ownerType, input.ownerId);
        const data = {
          ...owner,
          mediaType: input.mediaType,
          region: input.region ?? null,
          source: UPLOAD_SOURCE,
        };
        await ensureUnique(tx, data);
        stored = await this.storage.commit(staged, "media");
        const media = await tx.mediaAsset.create({
          data: {
            ...data,
            ...storedFields(stored),
            width: dimension(info.width),
            height: dimension(info.height),
          },
        });
        return { ...view(media), deduplicated: stored.deduplicated };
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

  private async find(mediaId: string): Promise<MediaAsset> {
    const media = await this.prisma.mediaAsset.findUnique({
      where: { id: mediaId },
    });
    if (!media) throw notFound("MEDIA", mediaId);
    return media;
  }

  @Get(":id")
  async get(@Param("id") mediaId: string): Promise<MediaView> {
    return view(await this.find(mediaId));
  }

  @Patch(":id")
  @UseInterceptors(UploadInterceptor)
  async update(
    @Param("id") mediaId: string,
    @NestUploadedFile() uploaded: UploadedFile | undefined,
    @Body() body: unknown,
  ): Promise<MediaView> {
    const staged = uploaded?.staged;
    let stored: StoredObject | undefined;
    try {
      let raw = body;
      if (
        uploaded &&
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        (raw as Record<string, unknown>).region === ""
      ) {
        raw = { ...(raw as Record<string, unknown>), region: null };
      }
      const input = staged
        ? parse(updateSchema, raw)
        : parsePatch(updateSchema, raw);
      if ((input.ownerType === undefined) !== (input.ownerId === undefined)) {
        throw new ApiError(
          400,
          "MEDIA_OWNER_REQUIRED",
          "更改媒体归属时必须同时提供 ownerType 和 ownerId",
        );
      }
      let info: MediaInfo | undefined;
      if (staged) {
        info = inspectMedia(await this.storage.readStaged(staged, 1024 * 1024));
      }
      return await this.prisma.write(async (tx) => {
        const current = await tx.mediaAsset.findUnique({ where: { id: mediaId } });
        if (!current) throw notFound("MEDIA", mediaId);
        const owner: Owner =
          input.ownerType !== undefined && input.ownerId !== undefined
            ? await resolveOwner(tx, input.ownerType, input.ownerId)
            : {
                gameId: current.gameId,
                releaseId: current.releaseId,
                romId: current.romId,
              };
        const data = {
          ...owner,
          mediaType: input.mediaType ?? current.mediaType,
          region: input.region !== undefined ? input.region : current.region,
          source: current.source,
        };
        await ensureUnique(tx, data, mediaId);
        if (staged) stored = await this.storage.commit(staged, "media");
        const updated = await tx.mediaAsset.update({
          where: { id: mediaId },
          data: {
            ...data,
            ...(stored
              ? {
                  ...storedFields(stored),
                  width: dimension(info?.width ?? null),
                  height: dimension(info?.height ?? null),
                }
              : {}),
          },
        });
        if (stored && current.storageKey !== stored.storageKey) {
          await this.cleanup.release(tx, [current.storageKey]);
        }
        return view(updated);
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
      if (staged) await this.storage.discard(staged);
    }
  }

  @Get(":id/content")
  async content(
    @Param("id") mediaId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const media = await this.find(mediaId);
    if (!media.storageKey) {
      throw new ApiError(404, "FILE_NOT_FOUND", "找不到存储的文件");
    }
    const size = await this.storage.size(media.storageKey);
    const chunks: Buffer[] = [];
    if (size > 0) {
      const stream = await this.storage.read(media.storageKey, {
        start: 0,
        end: Math.min(size, 64) - 1,
      });
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
    }
    const info = inspectMedia(Buffer.concat(chunks));
    await sendFile(this.storage, req, res, {
      storageKey: media.storageKey,
      fileName: `${media.id}.${info.extension}`,
      contentType: info.contentType,
      disposition: info.inline ? "inline" : "attachment",
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") mediaId: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const media = await tx.mediaAsset.findUnique({ where: { id: mediaId } });
      if (!media) throw notFound("MEDIA", mediaId);
      await tx.mediaAsset.delete({ where: { id: mediaId } });
      await this.cleanup.release(tx, [media.storageKey]);
    });
  }
}

@Module({ controllers: [MediaController] })
export class MediaModule {}

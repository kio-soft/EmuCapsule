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
  Res,
} from "@nestjs/common";
import {
  CLOUD_PROVIDERS,
  LINK_OWNER_TYPES,
  type LinkOwnerType,
  type Paginated,
} from "@emucapsule/shared";
import type { CloudLink, Prisma } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import {
  contains,
  id,
  listQuery,
  paginated,
  parse,
  parsePatch,
  queryBoolean,
  search,
  vocabulary,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService } from "../../prisma/prisma.service";
import {
  cloudLinkCreateSchema,
  createOwnedCloudLink,
  normalizeUrl,
  ownerWhere,
  requireOwner,
  type CloudLinkCreateInput,
} from "./cloud-link.create";
import { CloudLinkStorageService } from "./cloud-link-storage.service";
import {
  CloudTestDownloadService,
  type CloudTestDownloadResult,
} from "./cloud-test-download.service";

const provider = vocabulary("provider", CLOUD_PROVIDERS, "PROVIDER_UNKNOWN");

const genericCreateSchema = cloudLinkCreateSchema.extend({
  ownerType: vocabulary("ownerType", LINK_OWNER_TYPES),
  ownerId: id,
});

const updateSchema = cloudLinkCreateSchema.partial();

export { normalizeUrl };

type OwnerWhere = { romId: string } | { releaseId: string };

function linkOwner(link: CloudLink): OwnerWhere {
  if (link.romId) return { romId: link.romId };
  if (link.releaseId) return { releaseId: link.releaseId };
  throw new ApiError(500, "INTERNAL_ERROR", "网盘链接缺少归属");
}

/** 逗号分隔的归属 id，一次最多 100 个。 */
const ownerIdsSchema = z
  .string()
  .transform((value) => [...new Set(value.split(",").map((item) => item.trim()))])
  .pipe(z.array(id).min(1).max(100));

const listShape = {
  q: search,
  provider: provider.optional(),
  isPrimary: queryBoolean.optional(),
};

@Controller()
export class CloudLinkController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly testDownload: CloudTestDownloadService,
    private readonly files: CloudLinkStorageService,
  ) {}

  private async queryLinks(
    query: QueryParams,
    owner?: { type: LinkOwnerType; id: string },
  ): Promise<Paginated<CloudLink>> {
    const shape = owner
      ? listShape
      : {
          ...listShape,
          ownerType: vocabulary("ownerType", LINK_OWNER_TYPES).optional(),
          ownerId: id.optional(),
          ownerIds: ownerIdsSchema.optional(),
        };
    const { filters, page } = listQuery(query, shape);
    const f = filters as {
      q?: string;
      provider?: string;
      isPrimary?: boolean;
      ownerType?: LinkOwnerType;
      ownerId?: string;
      ownerIds?: string[];
    };

    let ownership: Prisma.CloudLinkWhereInput = {};
    if (owner) {
      ownership = await requireOwner(this.prisma, owner.type, owner.id);
    } else if (f.ownerIds !== undefined) {
      if (f.ownerId !== undefined) {
        throw new ApiError(400, "VALIDATION_FAILED", "请求字段不符合要求", {
          ownerIds: "不能与 ownerId 同时使用",
        });
      }
      if (!f.ownerType) {
        throw new ApiError(400, "CLOUD_LINK_OWNER_REQUIRED", "按 ownerIds 筛选时必须提供 ownerType");
      }
      const owners = { in: f.ownerIds };
      ownership = f.ownerType === "rom" ? { romId: owners } : { releaseId: owners };
    } else if (f.ownerId !== undefined) {
      if (!f.ownerType) {
        throw new ApiError(
          400,
          "CLOUD_LINK_OWNER_REQUIRED",
          "按 ownerId 筛选时必须提供 ownerType",
        );
      }
      ownership = ownerWhere(f.ownerType, f.ownerId);
    } else if (f.ownerType === "rom") {
      ownership = { romId: { not: null } };
    } else if (f.ownerType === "release") {
      ownership = { releaseId: { not: null } };
    }

    const where: Prisma.CloudLinkWhereInput = {
      ...ownership,
      ...(f.provider ? { provider: f.provider } : {}),
      ...(f.isPrimary !== undefined ? { isPrimary: f.isPrimary } : {}),
      ...(f.q
        ? { OR: [{ url: contains(f.q) }, { note: contains(f.q) }] }
        : {}),
    };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.cloudLink.findMany({
        where,
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.cloudLink.count({ where }),
    ]);
    return paginated(data, total, page);
  }

  @Get("cloud-links")
  list(@Query() query: QueryParams): Promise<Paginated<CloudLink>> {
    return this.queryLinks(query);
  }

  @Get("roms/:romId/cloud-links")
  listRom(
    @Param("romId") romId: string,
    @Query() query: QueryParams,
  ): Promise<Paginated<CloudLink>> {
    return this.queryLinks(query, { type: "rom", id: romId });
  }

  @Get("releases/:releaseId/cloud-links")
  listRelease(
    @Param("releaseId") releaseId: string,
    @Query() query: QueryParams,
  ): Promise<Paginated<CloudLink>> {
    return this.queryLinks(query, { type: "release", id: releaseId });
  }

  @Get("cloud-links/:id")
  async get(@Param("id") linkId: string): Promise<CloudLink> {
    const link = await this.prisma.cloudLink.findUnique({ where: { id: linkId } });
    if (!link) throw notFound("CLOUD_LINK", linkId);
    return link;
  }

  private async createFor(
    type: LinkOwnerType,
    ownerId: string,
    input: CloudLinkCreateInput,
    res: Response,
  ): Promise<CloudLink> {
    const result = await this.prisma.write((tx) =>
      createOwnedCloudLink(tx, type, ownerId, input),
    );
    if (type === "rom") await this.files.syncRom(ownerId);
    if (result.duplicate) {
      res.status(200);
      return Object.assign(result.link, { deduplicated: true });
    }
    res.status(201);
    return result.link;
  }

  @Post("cloud-links")
  create(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CloudLink> {
    const { ownerType, ownerId, ...input } = parse(genericCreateSchema, body);
    return this.createFor(ownerType, ownerId, input, res);
  }

  @Post("roms/:romId/cloud-links")
  createRom(
    @Param("romId") romId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CloudLink> {
    return this.createFor("rom", romId, parse(cloudLinkCreateSchema, body), res);
  }

  @Post("releases/:releaseId/cloud-links")
  createRelease(
    @Param("releaseId") releaseId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CloudLink> {
    return this.createFor("release", releaseId, parse(cloudLinkCreateSchema, body), res);
  }

  @Patch("cloud-links/:id")
  async update(
    @Param("id") linkId: string,
    @Body() body: unknown,
  ): Promise<CloudLink> {
    const input = parsePatch(updateSchema, body);
    const updated = await this.prisma.write(async (tx) => {
      const current = await tx.cloudLink.findUnique({ where: { id: linkId } });
      if (!current) throw notFound("CLOUD_LINK", linkId);
      const owner = linkOwner(current);
      const nextProvider = input.provider ?? current.provider;
      const nextUrl = input.url ?? current.url;
      const normalizedUrl = normalizeUrl(nextUrl);
      const duplicate = await tx.cloudLink.findFirst({
        where: {
          ...owner,
          provider: nextProvider,
          normalizedUrl,
          id: { not: linkId },
        },
      });
      if (duplicate) {
        throw new ApiError(
          409,
          "CLOUD_LINK_EXISTS",
          "这个归属下已经存在相同的网盘链接",
          { id: duplicate.id },
        );
      }
      if (input.isPrimary === true) {
        await tx.cloudLink.updateMany({
          where: { ...owner, isPrimary: true, id: { not: linkId } },
          data: { isPrimary: false },
        });
      }
      return tx.cloudLink.update({
        where: { id: linkId },
        data: {
          ...input,
          ...(input.url !== undefined ? { normalizedUrl } : {}),
        },
      });
    });
    if (updated.romId) await this.files.syncRom(updated.romId);
    return updated;
  }

  @Delete("cloud-links/:id")
  @HttpCode(204)
  async remove(@Param("id") linkId: string): Promise<void> {
    const current = await this.prisma.write(async (tx) => {
      const link = await tx.cloudLink.findUnique({ where: { id: linkId } });
      if (!link) throw notFound("CLOUD_LINK", linkId);
      await tx.cloudLink.delete({ where: { id: linkId } });
      return link;
    });
    if (current.romId) await this.files.syncRom(current.romId);
  }

  @Post("cloud-links/:id/test-download")
  @HttpCode(200)
  testDownloadLink(@Param("id") linkId: string): Promise<CloudTestDownloadResult> {
    return this.testDownload.run(linkId);
  }

  @Post("cloud-links/:id/transfer")
  async transfer(@Param("id") linkId: string): Promise<never> {
    if (!(await this.prisma.cloudLink.findUnique({ where: { id: linkId } }))) {
      throw notFound("CLOUD_LINK", linkId);
    }
    throw new ApiError(501, "TRANSFER_NOT_IMPLEMENTED", "网盘转存功能尚未实现");
  }
}

@Module({
  controllers: [CloudLinkController],
  providers: [CloudTestDownloadService, CloudLinkStorageService],
  exports: [CloudLinkStorageService],
})
export class CloudLinkModule {}

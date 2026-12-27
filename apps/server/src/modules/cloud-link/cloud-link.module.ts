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
import { PrismaService, type Tx } from "../../prisma/prisma.service";

const provider = vocabulary("provider", CLOUD_PROVIDERS, "PROVIDER_UNKNOWN");

const url = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .transform((value) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new ApiError(422, "URL_INVALID", "网盘地址不是有效的 URL", {
        url: "必须是 HTTP 或 HTTPS 地址",
      });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ApiError(422, "URL_INVALID", "网盘地址不是有效的 URL", {
        url: "必须是 HTTP 或 HTTPS 地址",
      });
    }
    return value;
  });

const password = z
  .string()
  .max(500)
  .refine((value) => !value.includes("\u0000"), "不能包含空字符")
  .nullable()
  .optional()
  .transform((value) => (value === "" ? null : value));

const createSchema = z
  .object({
    provider,
    url,
    password,
    isPrimary: z.boolean().optional(),
    note: z
      .string()
      .max(2000)
      .refine((value) => !value.includes("\u0000"), "不能包含空字符")
      .nullable()
      .optional(),
  })
  .strict();

const genericCreateSchema = createSchema.extend({
  ownerType: vocabulary("ownerType", LINK_OWNER_TYPES),
  ownerId: id,
});

const updateSchema = createSchema.partial();

export function normalizeUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
}

type OwnerWhere = { romId: string } | { releaseId: string };

function ownerWhere(type: LinkOwnerType, ownerId: string): OwnerWhere {
  return type === "rom" ? { romId: ownerId } : { releaseId: ownerId };
}

async function requireOwner(
  tx: Tx,
  type: LinkOwnerType,
  ownerId: string,
): Promise<OwnerWhere> {
  if (type === "rom") {
    if (!(await tx.rom.findUnique({ where: { id: ownerId } }))) {
      throw notFound("ROM", ownerId);
    }
  } else if (!(await tx.release.findUnique({ where: { id: ownerId } }))) {
    throw notFound("RELEASE", ownerId);
  }
  return ownerWhere(type, ownerId);
}

function linkOwner(link: CloudLink): OwnerWhere {
  if (link.romId) return { romId: link.romId };
  if (link.releaseId) return { releaseId: link.releaseId };
  throw new ApiError(500, "INTERNAL_ERROR", "网盘链接缺少归属");
}

const listShape = {
  q: search,
  provider: provider.optional(),
  isPrimary: queryBoolean.optional(),
};

@Controller()
export class CloudLinkController {
  constructor(private readonly prisma: PrismaService) {}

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
        };
    const { filters, page } = listQuery(query, shape);
    const f = filters as {
      q?: string;
      provider?: string;
      isPrimary?: boolean;
      ownerType?: LinkOwnerType;
      ownerId?: string;
    };

    let ownership: Prisma.CloudLinkWhereInput = {};
    if (owner) {
      ownership = await requireOwner(this.prisma, owner.type, owner.id);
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
    input: z.output<typeof createSchema>,
    res: Response,
  ): Promise<CloudLink> {
    const result = await this.prisma.write(async (tx) => {
      const owner = await requireOwner(tx, type, ownerId);
      const normalizedUrl = normalizeUrl(input.url);
      const existing = await tx.cloudLink.findFirst({
        where: { ...owner, provider: input.provider, normalizedUrl },
      });
      if (existing) {
        const data: Prisma.CloudLinkUpdateInput = {};
        if (!existing.password && input.password) {
          data.password = input.password;
        }
        if (input.isPrimary === true && !existing.isPrimary) {
          await tx.cloudLink.updateMany({
            where: { ...owner, isPrimary: true },
            data: { isPrimary: false },
          });
          data.isPrimary = true;
        }
        const link =
          Object.keys(data).length > 0
            ? await tx.cloudLink.update({ where: { id: existing.id }, data })
            : existing;
        return { link, duplicate: true };
      }

      const count = await tx.cloudLink.count({ where: owner });
      const isPrimary = input.isPrimary ?? count === 0;
      if (isPrimary) {
        await tx.cloudLink.updateMany({
          where: { ...owner, isPrimary: true },
          data: { isPrimary: false },
        });
      }
      const link = await tx.cloudLink.create({
        data: {
          ...owner,
          provider: input.provider,
          url: input.url,
          normalizedUrl,
          password: input.password ?? null,
          isPrimary,
          note: input.note ?? null,
        },
      });
      return { link, duplicate: false };
    });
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
    return this.createFor("rom", romId, parse(createSchema, body), res);
  }

  @Post("releases/:releaseId/cloud-links")
  createRelease(
    @Param("releaseId") releaseId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CloudLink> {
    return this.createFor("release", releaseId, parse(createSchema, body), res);
  }

  @Patch("cloud-links/:id")
  async update(
    @Param("id") linkId: string,
    @Body() body: unknown,
  ): Promise<CloudLink> {
    const input = parsePatch(updateSchema, body);
    return this.prisma.write(async (tx) => {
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
  }

  @Delete("cloud-links/:id")
  @HttpCode(204)
  async remove(@Param("id") linkId: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      if (!(await tx.cloudLink.findUnique({ where: { id: linkId } }))) {
        throw notFound("CLOUD_LINK", linkId);
      }
      await tx.cloudLink.delete({ where: { id: linkId } });
    });
  }

  @Post("cloud-links/:id/transfer")
  async transfer(@Param("id") linkId: string): Promise<never> {
    if (!(await this.prisma.cloudLink.findUnique({ where: { id: linkId } }))) {
      throw notFound("CLOUD_LINK", linkId);
    }
    throw new ApiError(501, "TRANSFER_NOT_IMPLEMENTED", "网盘转存功能尚未实现");
  }
}

@Module({ controllers: [CloudLinkController] })
export class CloudLinkModule {}

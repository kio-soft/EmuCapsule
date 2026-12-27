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
} from "@nestjs/common";
import type { Paginated, PlatformDto } from "@emucapsule/shared";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import {
  contains,
  listQuery,
  paginated,
  parse,
  parsePatch,
  requiredText,
  search,
  text,
  type Query as QueryParams,
} from "../../common/validation";
import { PrismaService } from "../../prisma/prisma.service";
import { CatalogService } from "../catalog/catalog.service";

const select = {
  id: true,
  code: true,
  name: true,
  manufacturer: true,
} as const;

const createSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9_-]*$/, "只能使用小写字母、数字、下划线和连字符"),
    name: requiredText,
    manufacturer: z
      .string()
      .trim()
      .max(500)
      .refine((value) => !value.includes("\u0000"), "不能包含空字符")
      .nullable()
      .optional(),
  })
  .strict();

const updateSchema = createSchema.partial();

@Controller("platforms")
export class PlatformController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: CatalogService,
  ) {}

  @Get()
  async list(@Query() query: QueryParams): Promise<Paginated<PlatformDto>> {
    await this.catalog.sync();
    const { filters, page } = listQuery(query, {
      q: search,
      manufacturer: text.optional(),
      code: text.optional(),
    });
    const where: Prisma.PlatformWhereInput = {
      ...(filters.code ? { code: filters.code } : {}),
      ...(filters.manufacturer
        ? { manufacturer: { equals: filters.manufacturer, mode: "insensitive" } }
        : {}),
      ...(filters.q
        ? {
            OR: [
              { code: contains(filters.q) },
              { name: contains(filters.q) },
              { manufacturer: contains(filters.q) },
            ],
          }
        : {}),
    };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.platform.findMany({
        where,
        select,
        orderBy: [{ code: "asc" }, { id: "asc" }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.platform.count({ where }),
    ]);
    return paginated(data, total, page);
  }

  @Get(":id")
  async get(@Param("id") id: string): Promise<PlatformDto> {
    const platform = await this.prisma.platform.findUnique({
      where: { id },
      select,
    });
    if (!platform) throw notFound("PLATFORM", id);
    return platform;
  }

  @Post()
  async create(@Body() body: unknown): Promise<PlatformDto> {
    const input = parse(createSchema, body);
    return this.prisma.write(async (tx) => {
      if (await tx.platform.findUnique({ where: { code: input.code } })) {
        throw new ApiError(409, "PLATFORM_CODE_EXISTS", "平台代码已经存在", {
          code: input.code,
        });
      }
      return tx.platform.create({ data: input, select });
    });
  }

  @Patch(":id")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<PlatformDto> {
    const input = parsePatch(updateSchema, body);
    return this.prisma.write(async (tx) => {
      if (!(await tx.platform.findUnique({ where: { id } }))) {
        throw notFound("PLATFORM", id);
      }
      if (input.code !== undefined) {
        const existing = await tx.platform.findUnique({
          where: { code: input.code },
        });
        if (existing && existing.id !== id) {
          throw new ApiError(409, "PLATFORM_CODE_EXISTS", "平台代码已经存在", {
            code: input.code,
          });
        }
      }
      return tx.platform.update({ where: { id }, data: input, select });
    });
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    await this.prisma.write(async (tx) => {
      const platform = await tx.platform.findUnique({
        where: { id },
        include: { _count: { select: { games: true, roms: true } } },
      });
      if (!platform) throw notFound("PLATFORM", id);
      if (platform._count.games > 0 || platform._count.roms > 0) {
        throw new ApiError(
          409,
          "PLATFORM_IN_USE",
          "这个平台下仍有游戏或 ROM，无法删除",
          {
            gameCount: platform._count.games,
            romCount: platform._count.roms,
          },
        );
      }
      await tx.platform.delete({ where: { id } });
    });
  }
}

@Module({ controllers: [PlatformController] })
export class PlatformModule {}

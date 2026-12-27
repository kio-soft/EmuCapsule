import type { Paginated } from "@emucapsule/shared";
import { z } from "zod";
import { ApiError } from "./errors";

export const text = z
  .string()
  .max(20000)
  .refine((value) => !value.includes("\u0000"), "不能包含空字符");

export const requiredText = z
  .string()
  .trim()
  .min(1, "不能为空")
  .max(500, "长度不能超过 500 个字符")
  .refine((value) => !value.includes("\u0000"), "不能包含空字符");

export const id = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("\u0000"), "不能包含空字符");

export const nullableText = text.nullable().optional();

export function vocabulary<const T extends readonly [string, ...string[]]>(
  field: string,
  values: T,
  code = "VALUE_NOT_ALLOWED",
): z.ZodType<T[number], z.ZodTypeDef, string> {
  return z.string().transform((value) => {
    if (!(values as readonly string[]).includes(value)) {
      throw new ApiError(422, code, "字段取值不在允许的范围内", {
        [field]: { allowed: [...values] },
      });
    }
    return value as T[number];
  });
}

export function parse<Output>(
  schema: z.ZodType<Output, z.ZodTypeDef, unknown>,
  input: unknown,
): Output {
  const result = schema.safeParse(input ?? {});
  if (result.success) {
    return result.data;
  }
  const details: Record<string, unknown> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.length > 0 ? issue.path.join(".") : "body";
    if (issue.code === "unrecognized_keys") {
      for (const unknownKey of issue.keys) {
        details[unknownKey] = "不支持这个字段";
      }
    } else {
      details[key] = translateIssue(issue);
    }
  }
  throw new ApiError(400, "VALIDATION_FAILED", "请求字段不符合要求", details);
}

function translateIssue(issue: z.ZodIssue): string {
  if (issue.code === "invalid_type") {
    if (issue.received === "undefined" || issue.received === "null") {
      return "缺少必填字段或字段不能为空";
    }
    return "字段类型不正确";
  }
  if (issue.code === "too_small") return "字段值过小或为空";
  if (issue.code === "too_big") return "字段值过大或过长";
  return issue.message;
}

export function parsePatch<Output>(
  schema: z.ZodType<Output, z.ZodTypeDef, unknown>,
  input: unknown,
): Output {
  const data = parse(schema, input);
  if (
    data &&
    typeof data === "object" &&
    Object.values(data).every((value) => value === undefined)
  ) {
    throw new ApiError(400, "VALIDATION_FAILED", "请至少提供一个要更新的字段");
  }
  return data;
}

export interface Page {
  page: number;
  pageSize: number;
  skip: number;
  take: number;
}

function positiveInt(value: unknown, fallback: number, max: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return null;
  return parsed;
}

export function pagination(query: Record<string, unknown>): Page {
  const page = positiveInt(query.page, 1, 1_000_000_000);
  const pageSize = positiveInt(query.pageSize, 20, 100);
  if (
    page === null ||
    pageSize === null ||
    !Number.isSafeInteger((page - 1) * pageSize) ||
    (page - 1) * pageSize > 2_147_483_647
  ) {
    throw new ApiError(
      400,
      "PAGINATION_INVALID",
      "分页参数无效：page 必须是正整数，pageSize 必须是 1 到 100 之间的整数",
      { page: query.page ?? null, pageSize: query.pageSize ?? null },
    );
  }
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

export function listQuery<T extends z.ZodRawShape>(
  query: Record<string, unknown>,
  shape: T,
): { filters: { [K in keyof T]: z.output<T[K]> }; page: Page } {
  const page = pagination(query);
  const rest = { ...query };
  delete rest.page;
  delete rest.pageSize;
  const filters = parse(
    z.object(shape).strict() as unknown as z.ZodType<
      { [K in keyof T]: z.output<T[K]> },
      z.ZodTypeDef,
      unknown
    >,
    rest,
  );
  return { filters, page };
}

export function paginated<T>(data: T[], total: number, page: Page): Paginated<T> {
  return {
    data,
    meta: { page: page.page, pageSize: page.pageSize, total },
  };
}

export function slice<T>(data: T[], page: Page): Paginated<T> {
  return paginated(data.slice(page.skip, page.skip + page.take), data.length, page);
}

export const search = z
  .string()
  .trim()
  .max(500)
  .refine((value) => !value.includes("\u0000"), "不能包含空字符")
  .optional();

export function contains(q: string): { contains: string; mode: "insensitive" } {
  return { contains: q, mode: "insensitive" };
}

export const queryInt = z
  .string()
  .regex(/^\d+$/, "必须是非负整数")
  .transform(Number)
  .refine((value) => Number.isSafeInteger(value) && value <= 2_147_483_647, "数值过大");

export const queryBoolean = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

export type Query = Record<string, unknown>;

export function changedFields<T extends object>(
  current: T,
  patch: object,
): string[] {
  const before = current as Record<string, unknown>;
  return Object.entries(patch)
    .filter(
      ([key, value]) => value !== undefined && before[key] !== value,
    )
    .map(([key]) => key);
}

export function lockFields(existing: string[], changed: string[]): string[] {
  return [...new Set([...existing, ...changed])];
}

export function serialSize(size: bigint): number {
  return Number(size);
}

export function serialize<T extends { size: bigint }>(
  value: T,
): Omit<T, "size"> & { size: number } {
  return { ...value, size: Number(value.size) };
}

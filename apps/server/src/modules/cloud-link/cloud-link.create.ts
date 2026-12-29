import {
  CLOUD_PROVIDERS,
  type LinkOwnerType,
} from "@emucapsule/shared";
import type { CloudLink } from "@prisma/client";
import { z } from "zod";
import { ApiError, notFound } from "../../common/errors";
import { vocabulary } from "../../common/validation";
import type { Tx } from "../../prisma/prisma.service";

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

export const cloudLinkCreateSchema = z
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

export type CloudLinkCreateInput = z.output<typeof cloudLinkCreateSchema>;

export function normalizeUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
}

type OwnerWhere = { romId: string } | { releaseId: string };

export function ownerWhere(type: LinkOwnerType, ownerId: string): OwnerWhere {
  return type === "rom" ? { romId: ownerId } : { releaseId: ownerId };
}

export async function requireOwner(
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

export async function createOwnedCloudLink(
  tx: Tx,
  type: LinkOwnerType,
  ownerId: string,
  input: CloudLinkCreateInput,
): Promise<{ link: CloudLink; duplicate: boolean }> {
  const owner = await requireOwner(tx, type, ownerId);
  const normalizedUrl = normalizeUrl(input.url);
  const existing = await tx.cloudLink.findFirst({
    where: { ...owner, provider: input.provider, normalizedUrl },
  });
  if (existing) {
    const data: {
      password?: string;
      isPrimary?: boolean;
    } = {};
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
}

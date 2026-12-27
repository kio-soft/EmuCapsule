export const MEDIA_OWNER_TYPES = ["game", "release", "rom"] as const;

export type MediaOwnerType = (typeof MEDIA_OWNER_TYPES)[number];

export const LINK_OWNER_TYPES = ["release", "rom"] as const;

export type LinkOwnerType = (typeof LINK_OWNER_TYPES)[number];

export interface MediaOwnerIds {
  gameId?: string | null;
  releaseId?: string | null;
  romId?: string | null;
}

export interface LinkOwnerIds {
  releaseId?: string | null;
  romId?: string | null;
}

function present(value: string | null | undefined): boolean {
  return value != null && value !== "";
}

/** How many media owners are set. The database requires this to be exactly 1. */
export function countMediaOwners(owner: MediaOwnerIds): number {
  return [owner.gameId, owner.releaseId, owner.romId].filter(present).length;
}

/** How many cloud-link owners are set. The database requires this to be exactly 1. */
export function countLinkOwners(owner: LinkOwnerIds): number {
  return [owner.releaseId, owner.romId].filter(present).length;
}

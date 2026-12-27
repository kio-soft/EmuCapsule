/** Markets a release is sold into. Orthogonal to variant type. */
export const REGIONS = [
  "world",
  "jp",
  "us",
  "eu",
  "cn",
  "kr",
  "asia",
  "other",
] as const;

export type Region = (typeof REGIONS)[number];

export function isRegion(value: string): value is Region {
  return (REGIONS as readonly string[]).includes(value);
}

/** What kind of release this is. Orthogonal to region. */
export const VARIANT_TYPES = [
  "original",
  "revision",
  "demo",
  "prototype",
  "translation",
  "hack",
  "sample",
  "compilation",
  "other",
] as const;

export type VariantType = (typeof VARIANT_TYPES)[number];

export function isVariantType(value: string): value is VariantType {
  return (VARIANT_TYPES as readonly string[]).includes(value);
}

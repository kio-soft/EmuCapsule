export const MEDIA_TYPES = [
  "cover",
  "box_back",
  "screenshot",
  "title_screen",
  "logo",
  "fanart",
  "disc",
  "cartridge",
  "manual",
  "video",
  "bezel",
  "marquee",
] as const;

export type MediaType = (typeof MEDIA_TYPES)[number];

export function isMediaType(value: string): value is MediaType {
  return (MEDIA_TYPES as readonly string[]).includes(value);
}

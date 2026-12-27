export const CLOUD_PROVIDERS = ["ctfile", "baidu", "tianyi", "115"] as const;

export type CloudProvider = (typeof CLOUD_PROVIDERS)[number];

export function isCloudProvider(value: string): value is CloudProvider {
  return (CLOUD_PROVIDERS as readonly string[]).includes(value);
}

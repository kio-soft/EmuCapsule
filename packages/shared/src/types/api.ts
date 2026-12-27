export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
}

export interface Paginated<T> {
  data: T[];
  meta: PaginationMeta;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
}

export interface PlatformDto {
  id: string;
  code: string;
  name: string;
  manufacturer: string | null;
}

export interface RomChecksums {
  crc32: string | null;
  md5: string | null;
  sha1: string | null;
}

export interface DirectDownloadDto extends RomChecksums {
  url: string;
  contentPath: string;
  expiresAt: string;
  fileName: string;
  size: number;
}

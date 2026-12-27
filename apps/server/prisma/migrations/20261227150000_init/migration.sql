-- CreateTable
CREATE TABLE "Platform" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "manufacturer" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Platform_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Game" (
    "id" TEXT NOT NULL,
    "platformId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sortTitle" TEXT NOT NULL,
    "description" TEXT,
    "developer" TEXT,
    "publisher" TEXT,
    "releaseYear" INTEGER,
    "userEditedFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Game_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GameSource" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "gameId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GameSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Release" (
    "id" TEXT NOT NULL,
    "gameId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "variantType" TEXT NOT NULL,
    "baseReleaseId" TEXT,
    "language" TEXT,
    "revision" TEXT,
    "userEditedFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Release_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Rom" (
    "id" TEXT NOT NULL,
    "platformId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "crc32" TEXT,
    "md5" TEXT,
    "sha1" TEXT,
    "storageKey" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Rom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReleaseRom" (
    "releaseId" TEXT NOT NULL,
    "romId" TEXT NOT NULL,
    "discNumber" INTEGER,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ReleaseRom_pkey" PRIMARY KEY ("releaseId","romId")
);

-- CreateTable
CREATE TABLE "MediaAsset" (
    "id" TEXT NOT NULL,
    "gameId" TEXT,
    "releaseId" TEXT,
    "romId" TEXT,
    "mediaType" TEXT NOT NULL,
    "region" TEXT,
    "source" TEXT NOT NULL,
    "storageKey" TEXT,
    "sourceUrl" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MediaAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CloudLink" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "normalizedUrl" TEXT NOT NULL,
    "password" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "romId" TEXT,
    "releaseId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CloudLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScrapeSource" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "note" TEXT,

    CONSTRAINT "ScrapeSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScrapeJob" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "targetIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "progressDone" INTEGER NOT NULL DEFAULT 0,
    "progressTotal" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScrapeJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScrapeLog" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScrapeLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Platform_code_key" ON "Platform"("code");

-- CreateIndex
CREATE INDEX "Game_platformId_idx" ON "Game"("platformId");

-- CreateIndex
CREATE INDEX "Game_sortTitle_idx" ON "Game"("sortTitle");

-- CreateIndex
CREATE UNIQUE INDEX "GameSource_source_sourceId_key" ON "GameSource"("source", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "GameSource_gameId_source_key" ON "GameSource"("gameId", "source");

-- CreateIndex
CREATE INDEX "Release_gameId_idx" ON "Release"("gameId");

-- CreateIndex
CREATE INDEX "Release_region_idx" ON "Release"("region");

-- CreateIndex
CREATE INDEX "Release_variantType_idx" ON "Release"("variantType");

-- CreateIndex
CREATE INDEX "Rom_platformId_idx" ON "Rom"("platformId");

-- CreateIndex
CREATE INDEX "Rom_sha1_idx" ON "Rom"("sha1");

-- CreateIndex
CREATE INDEX "ReleaseRom_romId_idx" ON "ReleaseRom"("romId");

-- CreateIndex
CREATE INDEX "MediaAsset_gameId_idx" ON "MediaAsset"("gameId");

-- CreateIndex
CREATE INDEX "MediaAsset_releaseId_idx" ON "MediaAsset"("releaseId");

-- CreateIndex
CREATE INDEX "MediaAsset_romId_idx" ON "MediaAsset"("romId");

-- CreateIndex
CREATE INDEX "MediaAsset_mediaType_idx" ON "MediaAsset"("mediaType");

-- CreateIndex
CREATE INDEX "CloudLink_romId_idx" ON "CloudLink"("romId");

-- CreateIndex
CREATE INDEX "CloudLink_releaseId_idx" ON "CloudLink"("releaseId");

-- CreateIndex
CREATE INDEX "CloudLink_provider_idx" ON "CloudLink"("provider");

-- CreateIndex
CREATE INDEX "ScrapeJob_source_idx" ON "ScrapeJob"("source");

-- CreateIndex
CREATE INDEX "ScrapeJob_status_idx" ON "ScrapeJob"("status");

-- CreateIndex
CREATE INDEX "ScrapeLog_jobId_idx" ON "ScrapeLog"("jobId");

-- AddForeignKey
ALTER TABLE "Game" ADD CONSTRAINT "Game_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "Platform"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameSource" ADD CONSTRAINT "GameSource_gameId_fkey" FOREIGN KEY ("gameId") REFERENCES "Game"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Release" ADD CONSTRAINT "Release_gameId_fkey" FOREIGN KEY ("gameId") REFERENCES "Game"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Release" ADD CONSTRAINT "Release_baseReleaseId_fkey" FOREIGN KEY ("baseReleaseId") REFERENCES "Release"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Rom" ADD CONSTRAINT "Rom_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "Platform"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReleaseRom" ADD CONSTRAINT "ReleaseRom_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "Release"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReleaseRom" ADD CONSTRAINT "ReleaseRom_romId_fkey" FOREIGN KEY ("romId") REFERENCES "Rom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaAsset" ADD CONSTRAINT "MediaAsset_gameId_fkey" FOREIGN KEY ("gameId") REFERENCES "Game"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaAsset" ADD CONSTRAINT "MediaAsset_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "Release"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaAsset" ADD CONSTRAINT "MediaAsset_romId_fkey" FOREIGN KEY ("romId") REFERENCES "Rom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CloudLink" ADD CONSTRAINT "CloudLink_romId_fkey" FOREIGN KEY ("romId") REFERENCES "Rom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CloudLink" ADD CONSTRAINT "CloudLink_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "Release"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScrapeJob" ADD CONSTRAINT "ScrapeJob_source_fkey" FOREIGN KEY ("source") REFERENCES "ScrapeSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScrapeLog" ADD CONSTRAINT "ScrapeLog_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ScrapeJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- MediaAsset: gameId / releaseId / romId 恰有一个非空
ALTER TABLE "MediaAsset" ADD CONSTRAINT "MediaAsset_exactly_one_owner" CHECK (
    (
        (CASE WHEN "gameId" IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN "releaseId" IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN "romId" IS NOT NULL THEN 1 ELSE 0 END)
    ) = 1
);

-- CloudLink: romId / releaseId 恰有一个非空
ALTER TABLE "CloudLink" ADD CONSTRAINT "CloudLink_exactly_one_owner" CHECK (
    (
        (CASE WHEN "romId" IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN "releaseId" IS NOT NULL THEN 1 ELSE 0 END)
    ) = 1
);

-- Release.baseReleaseId 不能指向自己
ALTER TABLE "Release" ADD CONSTRAINT "Release_base_not_self" CHECK (
    "baseReleaseId" IS NULL OR "baseReleaseId" <> "id"
);

-- 补缺比对键：空地区与具体地区是不同的键
CREATE UNIQUE INDEX "MediaAsset_game_dedupe" ON "MediaAsset" (
    "gameId", "mediaType", COALESCE("region", ''), "source"
) WHERE "gameId" IS NOT NULL;

CREATE UNIQUE INDEX "MediaAsset_release_dedupe" ON "MediaAsset" (
    "releaseId", "mediaType", COALESCE("region", ''), "source"
) WHERE "releaseId" IS NOT NULL;

CREATE UNIQUE INDEX "MediaAsset_rom_dedupe" ON "MediaAsset" (
    "romId", "mediaType", COALESCE("region", ''), "source"
) WHERE "romId" IS NOT NULL;

-- 同一主人下最多一条主链接
CREATE UNIQUE INDEX "CloudLink_rom_primary" ON "CloudLink" ("romId")
WHERE "isPrimary" = true AND "romId" IS NOT NULL;

CREATE UNIQUE INDEX "CloudLink_release_primary" ON "CloudLink" ("releaseId")
WHERE "isPrimary" = true AND "releaseId" IS NOT NULL;

-- 同一主人、提供方、规范化地址只保留一条
CREATE UNIQUE INDEX "CloudLink_rom_dedupe" ON "CloudLink" ("romId", "provider", "normalizedUrl")
WHERE "romId" IS NOT NULL;

CREATE UNIQUE INDEX "CloudLink_release_dedupe" ON "CloudLink" ("releaseId", "provider", "normalizedUrl")
WHERE "releaseId" IS NOT NULL;

CREATE OR REPLACE FUNCTION "Release_base_check"() RETURNS trigger AS $$
DECLARE
  current_id text;
  seen text[] := ARRAY[]::text[];
  base_game text;
BEGIN
  IF NEW."baseReleaseId" IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW."baseReleaseId" = NEW."id" THEN
    RAISE EXCEPTION 'baseReleaseId cannot reference itself';
  END IF;
  SELECT "gameId" INTO base_game FROM "Release" WHERE "id" = NEW."baseReleaseId";
  IF base_game IS DISTINCT FROM NEW."gameId" THEN
    RAISE EXCEPTION 'baseReleaseId must belong to the same game';
  END IF;
  current_id := NEW."baseReleaseId";
  WHILE current_id IS NOT NULL LOOP
    IF current_id = NEW."id" OR current_id = ANY(seen) THEN
      RAISE EXCEPTION 'baseReleaseId chain cannot contain a cycle';
    END IF;
    seen := array_append(seen, current_id);
    SELECT "baseReleaseId" INTO current_id FROM "Release" WHERE "id" = current_id;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Release_base_check_trg"
BEFORE INSERT OR UPDATE OF "baseReleaseId", "gameId" ON "Release"
FOR EACH ROW
EXECUTE PROCEDURE "Release_base_check"();

CREATE OR REPLACE FUNCTION "ReleaseRom_platform_check"() RETURNS trigger AS $$
DECLARE
  rom_platform text;
  game_platform text;
BEGIN
  SELECT "platformId" INTO rom_platform FROM "Rom" WHERE "id" = NEW."romId";
  SELECT g."platformId" INTO game_platform
  FROM "Release" r
  JOIN "Game" g ON g."id" = r."gameId"
  WHERE r."id" = NEW."releaseId";
  IF rom_platform IS DISTINCT FROM game_platform THEN
    RAISE EXCEPTION 'Rom and Release must share the same platform';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ReleaseRom_platform_check_trg"
BEFORE INSERT OR UPDATE OF "releaseId", "romId" ON "ReleaseRom"
FOR EACH ROW
EXECUTE PROCEDURE "ReleaseRom_platform_check"();

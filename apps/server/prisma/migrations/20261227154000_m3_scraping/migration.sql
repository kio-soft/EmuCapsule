-- AlterTable
ALTER TABLE "GameSource" ADD COLUMN     "fetchedAt" TIMESTAMP(3),
ADD COLUMN     "normalized" JSONB,
ADD COLUMN     "rawPayload" JSONB;

-- AlterTable
ALTER TABLE "MediaAsset" ADD COLUMN     "checksum" TEXT,
ADD COLUMN     "crc32" TEXT,
ADD COLUMN     "error" TEXT,
ADD COLUMN     "md5" TEXT,
ADD COLUMN     "scrapeJobId" TEXT,
ADD COLUMN     "size" BIGINT,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'stored';

-- AlterTable
ALTER TABLE "ScrapeJob" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "finishedAt" TIMESTAMP(3),
ADD COLUMN     "initialized" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "resumeAt" TIMESTAMP(3),
ADD COLUMN     "scheduleId" TEXT;

-- CreateTable
CREATE TABLE "ScrapeItem" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "gameId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "sourceId" TEXT,
    "confirmed" BOOLEAN NOT NULL DEFAULT false,
    "candidates" JSONB,
    "rawPayload" JSONB,
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScrapeItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScrapeSchedule" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "targetIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cron" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastRunAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScrapeSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LaunchBoxGame" (
    "id" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "LaunchBoxGame_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LaunchBoxIndex" (
    "id" TEXT NOT NULL,
    "archiveId" TEXT NOT NULL,
    "etag" TEXT,
    "lastModified" TEXT,
    "gameCount" INTEGER NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LaunchBoxIndex_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScrapeItem_jobId_status_idx" ON "ScrapeItem"("jobId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ScrapeItem_jobId_scope_targetId_key" ON "ScrapeItem"("jobId", "scope", "targetId");

-- CreateIndex
CREATE INDEX "ScrapeSchedule_enabled_nextRunAt_idx" ON "ScrapeSchedule"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "LaunchBoxGame_platform_idx" ON "LaunchBoxGame"("platform");

-- CreateIndex
CREATE INDEX "MediaAsset_status_idx" ON "MediaAsset"("status");

-- CreateIndex
CREATE INDEX "MediaAsset_scrapeJobId_idx" ON "MediaAsset"("scrapeJobId");

-- AddForeignKey
ALTER TABLE "MediaAsset" ADD CONSTRAINT "MediaAsset_scrapeJobId_fkey" FOREIGN KEY ("scrapeJobId") REFERENCES "ScrapeJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScrapeItem" ADD CONSTRAINT "ScrapeItem_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ScrapeJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

UPDATE "MediaAsset" SET "status" = 'missing' WHERE "storageKey" IS NULL;


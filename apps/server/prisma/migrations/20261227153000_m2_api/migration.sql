-- CreateTable
CREATE TABLE "AuthSession" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "credentialHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DownloadTask" (
    "id" TEXT NOT NULL,
    "romId" TEXT,
    "releaseId" TEXT,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DownloadTask_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AuthSession_tokenHash_key" ON "AuthSession"("tokenHash");

-- CreateIndex
CREATE INDEX "AuthSession_expiresAt_idx" ON "AuthSession"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "DownloadTask_romId_key" ON "DownloadTask"("romId");

-- CreateIndex
CREATE UNIQUE INDEX "DownloadTask_releaseId_key" ON "DownloadTask"("releaseId");

-- CreateIndex
CREATE INDEX "DownloadTask_status_idx" ON "DownloadTask"("status");

-- CreateIndex
CREATE INDEX "Rom_storageKey_idx" ON "Rom"("storageKey");

-- CreateIndex
CREATE INDEX "MediaAsset_storageKey_idx" ON "MediaAsset"("storageKey");

-- AddForeignKey
ALTER TABLE "DownloadTask" ADD CONSTRAINT "DownloadTask_romId_fkey" FOREIGN KEY ("romId") REFERENCES "Rom"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DownloadTask" ADD CONSTRAINT "DownloadTask_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "Release"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DownloadTask" ADD CONSTRAINT "DownloadTask_exactly_one_owner" CHECK (
    (
        (CASE WHEN "romId" IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN "releaseId" IS NOT NULL THEN 1 ELSE 0 END)
    ) = 1
);

-- AlterTable
ALTER TABLE "Game" ADD COLUMN "catalogKey" TEXT,
ADD COLUMN "catalogOwned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "catalogHidden" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "catalogTitle" TEXT;

-- AlterTable
ALTER TABLE "Release" ADD COLUMN "catalogKey" TEXT,
ADD COLUMN "catalogHidden" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "Game_catalogKey_key" ON "Game"("catalogKey");

-- CreateIndex
CREATE UNIQUE INDEX "Release_catalogKey_key" ON "Release"("catalogKey");

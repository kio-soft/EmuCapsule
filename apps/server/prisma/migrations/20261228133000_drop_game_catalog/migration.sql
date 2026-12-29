-- 放弃游戏清单导入后移除清单字段。
DROP INDEX IF EXISTS "Game_catalogKey_key";
DROP INDEX IF EXISTS "Release_catalogKey_key";

ALTER TABLE "Game" DROP COLUMN IF EXISTS "catalogKey",
DROP COLUMN IF EXISTS "catalogOwned",
DROP COLUMN IF EXISTS "catalogHidden",
DROP COLUMN IF EXISTS "catalogTitle";

ALTER TABLE "Release" DROP COLUMN IF EXISTS "catalogKey",
DROP COLUMN IF EXISTS "catalogHidden";

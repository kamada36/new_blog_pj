-- ストーリーとリールを分ける: 縦型の動画に種別(kind)を付け、1つの投稿に、種別ごとに1本まで作れるようにする。
-- 既存の行は、リールとして投稿したものなので、種別は "reel"(既定値)。

-- AlterTable
ALTER TABLE "InstagramReel" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'reel';

-- DropIndex
DROP INDEX "InstagramReel_postId_key";

-- CreateIndex
CREATE UNIQUE INDEX "InstagramReel_postId_kind_key" ON "InstagramReel"("postId", "kind");

-- AlterTable
ALTER TABLE "InstagramSetting" ADD COLUMN     "storyAuto" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "storyDelayHours" INTEGER NOT NULL DEFAULT 1;

-- いまの「自動作成」の設定は、告知の動画(これからはストーリー)の設定として引き継ぐ。
-- リール(投稿の内容をまとめた動画)は、新しい機能なので、オフ・3時間後から始める。
UPDATE "InstagramSetting" SET "storyAuto" = "reelAuto", "storyDelayHours" = "reelDelayHours";
UPDATE "InstagramSetting" SET "reelAuto" = false, "reelDelayHours" = 3;

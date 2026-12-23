-- アイキャッチ画像に使った構図・画材・差し色・キャラクターの記録(直近と同じ構図・画材が続かないようにするため、また、効果(CTR)の分析のため)
ALTER TABLE "Media" ADD COLUMN "eyecatchComposition" TEXT;
ALTER TABLE "Media" ADD COLUMN "eyecatchMedium" TEXT;
ALTER TABLE "Media" ADD COLUMN "eyecatchAccent" TEXT;
ALTER TABLE "Media" ADD COLUMN "eyecatchCharacters" TEXT;

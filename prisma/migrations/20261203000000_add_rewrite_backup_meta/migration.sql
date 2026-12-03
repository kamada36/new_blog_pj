-- AlterTable
-- SEOリライトでタイトル(metaTitle)・メタディスクリプションを自動更新したときの「元に戻す」用。NULL = メタ情報は退避していない(復元しない)。
ALTER TABLE "ArticleRewriteBackup" ADD COLUMN "originalMetaTitle" TEXT,
ADD COLUMN "originalMetaDescription" TEXT;

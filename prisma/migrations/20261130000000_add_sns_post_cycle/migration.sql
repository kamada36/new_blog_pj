-- AlterTable
ALTER TABLE "SnsPost" ADD COLUMN     "cycle" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "needsRephrase" BOOLEAN NOT NULL DEFAULT false;

-- DropIndex
DROP INDEX "SnsPost_articleId_variant_key";

-- CreateIndex
CREATE UNIQUE INDEX "SnsPost_articleId_variant_cycle_key" ON "SnsPost"("articleId", "variant", "cycle");

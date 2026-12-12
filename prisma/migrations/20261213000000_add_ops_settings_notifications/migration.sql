-- CreateTable
CREATE TABLE "OpsSetting" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpsSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsNotification" (
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsNotification_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "OpsNotification_kind_sentAt_idx" ON "OpsNotification"("kind", "sentAt");


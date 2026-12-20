-- リールの平均視聴時間(ミリ秒)。リール以外は0。
ALTER TABLE "OpsSocialMetricDaily" ADD COLUMN "avgWatchMs" INTEGER NOT NULL DEFAULT 0;

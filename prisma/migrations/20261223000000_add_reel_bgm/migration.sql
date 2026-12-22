-- リールのBGM: 設定(付けるか)と、動画に入れたBGMの名前
ALTER TABLE "InstagramSetting" ADD COLUMN "reelBgm" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "InstagramReel" ADD COLUMN "bgmName" TEXT;

import "server-only";
import sharp from "sharp";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "../format";
import { withJfifHeader } from "@/lib/ogp/render";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";

// スライド画像(1080×1350)を、リール用の縦長のシーン画像(1080×1920)にする。
// Instagramのリールは、上下の端(約14%)にアカウント名・ボタンなどが重なる。スライドを中央に置くと、スライドの文字は、その重なりを避けられる
// (1920 − 1350 = 570 なので、上下に285pxずつ残る)。余った上下には、スライドをぼかして暗くしたものを敷く。

const BACKGROUND_BLUR = 38;
/** 背景を暗くする度合い(1で変えない)。中央のスライドが、はっきり浮かぶように */
const BACKGROUND_BRIGHTNESS = 0.55;

/** スライド画像(JPEG)から、リールのシーン画像(JPEG)を作る。 */
export async function composeScene(slide: Buffer): Promise<Buffer> {
  const foreground = await sharp(slide).resize({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, fit: "fill" }).toBuffer();
  const background = await sharp(slide)
    .resize({ width: REEL_WIDTH, height: REEL_HEIGHT, fit: "cover" })
    .blur(BACKGROUND_BLUR)
    .modulate({ brightness: BACKGROUND_BRIGHTNESS })
    .toBuffer();
  const top = Math.round((REEL_HEIGHT - SLIDE_HEIGHT) / 2);
  const jpeg = await sharp(background)
    .composite([{ input: foreground, left: Math.round((REEL_WIDTH - SLIDE_WIDTH) / 2), top }])
    .toColorspace("srgb")
    .jpeg({ quality: 92 })
    .toBuffer();
  // Instagram APIが、表紙の画像(cover_url)として受け付けるJPEG(JFIFヘッダ付き)にする
  return withJfifHeader(jpeg);
}

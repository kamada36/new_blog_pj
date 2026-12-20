import "server-only";
import sharp from "sharp";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "../format";
import { withJfifHeader } from "@/lib/ogp/render";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";
import { COVER_SCALE, COVER_TOP } from "./patterns";

// スライド画像(1080×1350)を、リール用の縦長のシーン画像(1080×1920)にする。
// Instagramのリールは、上下の端(上約14%・下約22%)にアカウント名・ボタン・説明文が重なる。
// 表紙は少し小さくして(COVER_SCALE)、上に寄せずに置く(COVER_TOP)。上にできた余白に、文字・ステッカーを置くため(キャラクターの顔に被せない)。
// 余った所には、スライドをぼかして暗くしたものを敷く。

const BACKGROUND_BLUR = 38;
/** 背景を暗くする度合い(1で変えない)。中央のスライドが、はっきり浮かぶように */
const BACKGROUND_BRIGHTNESS = 0.55;

/** スライド画像から、リールのシーン画像(JPEG)を作る。 */
export async function composeScene(slide: Buffer): Promise<Buffer> {
  const width = Math.round(SLIDE_WIDTH * COVER_SCALE);
  const height = Math.round(SLIDE_HEIGHT * COVER_SCALE);
  const foreground = await sharp(slide).resize({ width, height, fit: "fill" }).toBuffer();
  const background = await sharp(slide)
    .resize({ width: REEL_WIDTH, height: REEL_HEIGHT, fit: "cover" })
    .blur(BACKGROUND_BLUR)
    .modulate({ brightness: BACKGROUND_BRIGHTNESS })
    .toBuffer();
  const jpeg = await sharp(background)
    .composite([{ input: foreground, left: Math.round((REEL_WIDTH - width) / 2), top: COVER_TOP }])
    .toColorspace("srgb")
    .jpeg({ quality: 92 })
    .toBuffer();
  // Instagram APIが、表紙の画像(cover_url)として受け付けるJPEG(JFIFヘッダ付き)にする
  return withJfifHeader(jpeg);
}

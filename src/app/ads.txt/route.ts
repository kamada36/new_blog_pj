import { adsTxtLine, getAdSensePublisherId } from "@/lib/adsense";

// ads.txt: 広告を配信できる事業者を、サイト運営者が宣言するファイル(Googleアドセンスで推奨・実質必須)。
// パブリッシャーID(環境変数 ADSENSE_PUBLISHER_ID)から生成する。未設定のときは存在しないものとして404を返す。
export function GET() {
  const publisherId = getAdSensePublisherId();
  if (!publisherId) return new Response("Not Found", { status: 404 });

  return new Response(`${adsTxtLine(publisherId)}\n`, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}

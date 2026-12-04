// Googleアドセンスの申請・サイト連携に使うパブリッシャーID(環境変数 ADSENSE_PUBLISHER_ID)。
//
// 設定すると、①全ページの <head> に確認用のメタタグ(google-adsense-account)を出し、②/ads.txt を配信する。
// 未設定なら、どちらも出さない(サイトの表示は何も変わらない)。値はAdSenseの管理画面に表示される「ca-pub-」で始まる文字列。
// 広告そのものの表示(広告ユニットの設置)は、審査に通った後の実装で行う。

/** "ca-pub-1234567890123456" 形式(pub-… だけが渡されても受け付ける)。不正な値は null にして、出力しない。 */
export function getAdSensePublisherId(): string | null {
  const raw = process.env.ADSENSE_PUBLISHER_ID?.trim();
  if (!raw) return null;
  const match = /^(?:ca-)?(pub-\d{10,20})$/.exec(raw);
  return match ? `ca-${match[1]}` : null;
}

/** ads.txt の1行(Googleの固定の認証ID f08c47fec0942fa0 を含む)。`pub-…` は `ca-` を除いた形で書く。 */
export function adsTxtLine(publisherId: string): string {
  return `google.com, ${publisherId.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0`;
}

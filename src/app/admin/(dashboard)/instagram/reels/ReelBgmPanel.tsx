import { bgmPrefix, type BgmTrack } from "@/lib/instagram/reel/bgm";

/** リールのBGMの音源の一覧(R2の instagram/bgm/ にあるもの)。試聴できる。追加・削除は、R2で行う。 */
export function ReelBgmPanel({ tracks, enabled, error }: { tracks: BgmTrack[] | null; enabled: boolean; error?: string }) {
  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">BGMの音源</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        動画を作るときに、下の音源から1曲をランダムに選んで、動画に入れます(直前のリールと同じ曲は避けます。曲のランダムな位置から、動画の長さぶんを使います)。
        動画に組み込むため、投稿したあとに変えることはできません。変えたいときは、「動画を作り直す」を押すと、選び直します。
        {!enabled && " 「BGMを付ける」がオフのため、いまは、無音で作られます(上の「自動作成の設定」で変えられます)。"}
      </p>
      {error ? (
        <p className="mt-3 text-xs text-red-600">音源の一覧を取得できませんでした: {error}</p>
      ) : !tracks || tracks.length === 0 ? (
        <p className="mt-3 text-sm text-foreground-muted">音源がありません(無音で作られます)。</p>
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {tracks.map((t) => (
            <li key={t.key} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-semibold">{t.name}</span>
              <span className="text-xs text-foreground-muted">{(t.size / 1048576).toFixed(1)}MB</span>
              <audio controls preload="none" src={t.url} className="h-8 w-56" />
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-foreground-muted">
        追加: パソコンで <code className="rounded bg-surface-muted px-1">npm run bgm:upload -- 音源のファイルまたはフォルダ</code> を実行するか、CloudflareのR2の画面で、フォルダ <code className="rounded bg-surface-muted px-1">{bgmPrefix()}</code> に置いてください
        (mp3・m4a・aac・wav・ogg・flac。1ファイル40MBまで)。ファイル名が、曲の名前として記録されます。削除は、R2の画面から。
      </p>
    </section>
  );
}

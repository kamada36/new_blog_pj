import Link from "next/link";
import { readGscCredentials } from "@/lib/seo/gsc";
import { AUDIT_DAYS, loadSiteAudit } from "@/lib/seo/audit/load";
import { AuditWorkbench } from "./AuditWorkbench";

export const dynamic = "force-dynamic";

// SEO診断: どの記事を先にリライトするかを決めるための画面。
//   ・インデックス確認: 検索に一度も表示されない記事が、そもそもGoogleに登録されているか(Search ConsoleのURL検査API)
//   ・競合・機会: サイト全体の検索クエリから、記事同士の競合と、順位が低いクエリを探す
//   ・リライトの効果: リライトの前後で、表示回数がどう変わったか
// 検索実績は、運用の自動化が毎日取り込んでいるデータ(/admin/ops)を使う。ここではSearch ConsoleのAPIを呼ばない(インデックス確認のボタンを除く)。

const CARD_CLASS = "rounded-2xl border border-border bg-surface p-5";

export default async function AdminSeoAuditPage() {
  const audit = await loadSiteAudit();
  const inspectionAvailable = readGscCredentials().credentials !== null;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <header>
        <h1 className="text-xl font-bold">SEO診断</h1>
        <p className="mt-1 text-xs text-foreground-muted">
          どの記事から手を入れるかを決めるための診断です。リライトは「AIリライト」画面で行います。
          {audit.latestDate && (
            <>
              {" "}
              検索実績: {audit.windowStart} 〜 {audit.latestDate}(過去{AUDIT_DAYS}日)
            </>
          )}
        </p>
      </header>

      {!audit.latestDate ? (
        <div className={CARD_CLASS}>
          <p className="text-sm font-semibold">検索実績のデータが、まだ取り込まれていません。</p>
          <p className="mt-1 text-xs text-foreground-muted">
            <Link href="/admin/ops" className="font-semibold text-accent-dark hover:underline">
              運用
            </Link>
            の画面で「過去90日を取り込む」を実行すると、この画面に診断が表示されます。
          </p>
        </div>
      ) : (
        <AuditWorkbench articles={audit.articles} cannibal={audit.cannibal} opportunities={audit.opportunities} inspectionAvailable={inspectionAvailable} />
      )}
    </div>
  );
}

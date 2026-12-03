"use client";

import type { SeoReportView } from "@/lib/seo/types";

// 記事ごとの「SEOデータ連携」の設定欄と、実行後のレポート表示。
// 有効にすると、リライトの前にサジェスト・競合の見出し・Search Consoleの実績を集め、不足している検索意図・見出し・FAQを補う。

export interface SeoPanelState {
  enabled: boolean;
  /** カンマ区切り。空なら記事のタグ・メタキーワード・タイトルから自動抽出 */
  keywords: string;
  keywordMode: "override" | "merge";
  /** 1行に1URL。空なら競合の分析は(検索APIが設定されていなければ)省く */
  competitors: string;
  useGsc: boolean;
  /** AIのタイトル案・メタディスクリプション案から最適なものを選んで、リライトと一緒に反映する */
  applyMeta: boolean;
}

export const DEFAULT_SEO_STATE: SeoPanelState = {
  enabled: false,
  keywords: "",
  keywordMode: "override",
  competitors: "",
  useGsc: true,
  applyMeta: true,
};

const INPUT_CLASS =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm outline-none focus:border-accent disabled:opacity-60";

const GSC_LABELS: Record<SeoReportView["gsc"]["status"], string> = {
  ok: "取得しました",
  skipped: "スキップ",
  empty: "データなし(スキップ)",
  error: "取得できず(スキップ)",
};

export function SeoOptionsPanel({
  state,
  onChange,
  disabled,
}: {
  state: SeoPanelState;
  onChange: (next: SeoPanelState) => void;
  disabled: boolean;
}) {
  const set = (patch: Partial<SeoPanelState>) => onChange({ ...state, ...patch });

  return (
    <div className="mt-3 rounded-xl border border-border bg-surface-muted p-3">
      <label className="flex items-center gap-2 text-sm font-semibold">
        <input type="checkbox" checked={state.enabled} onChange={(e) => set({ enabled: e.target.checked })} disabled={disabled} />
        SEOデータを使ってリライトする
      </label>
      <p className="mt-1 text-xs text-foreground-muted">
        Googleサジェスト・競合記事の見出し・Search Consoleの実績を集め、不足している検索意図・見出し・FAQを補います(体験談・数字・リンクは変更しません)。
        収集に1〜2分ほど余分にかかります。
      </p>

      {state.enabled && (
        <div className="mt-3 flex flex-col gap-3">
          <div>
            <label className="text-xs font-semibold text-foreground-muted">キーワード(カンマ区切り・任意。空ならタグ・メタキーワード・タイトルから自動抽出)</label>
            <input
              type="text"
              value={state.keywords}
              onChange={(e) => set({ keywords: e.target.value })}
              placeholder="例: 未経験 IT転職, 製造業 エンジニア 転職"
              disabled={disabled}
              className={`${INPUT_CLASS} mt-1`}
            />
            <div className="mt-1 flex flex-wrap gap-4 text-xs">
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  checked={state.keywordMode === "override"}
                  onChange={() => set({ keywordMode: "override" })}
                  disabled={disabled}
                />
                指定したキーワードだけを使う
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="radio"
                  checked={state.keywordMode === "merge"}
                  onChange={() => set({ keywordMode: "merge" })}
                  disabled={disabled}
                />
                自動抽出したキーワードにも加える
              </label>
            </div>
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground-muted">競合記事のURL(1行に1つ・最大5件・任意)</label>
            <textarea
              value={state.competitors}
              onChange={(e) => set({ competitors: e.target.value })}
              rows={2}
              placeholder="https://example.com/competitor-article/"
              disabled={disabled}
              className={`${INPUT_CLASS} mt-1`}
            />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={state.useGsc} onChange={(e) => set({ useGsc: e.target.checked })} disabled={disabled} />
            Search Consoleの実績(順位5〜20位・CTRが低いクエリ)を使う(未設定・データ0件のときは自動でスキップ)
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={state.applyMeta} onChange={(e) => set({ applyMeta: e.target.checked })} disabled={disabled} />
            AIの案から最適なタイトル(検索結果の表示)・メタディスクリプションを選び、一緒に反映する(「元に戻す」で復元できます。現在の値のほうが良ければ変えません)
          </label>
        </div>
      )}
    </div>
  );
}

export function SeoReportPanel({ report }: { report: SeoReportView }) {
  const ai = report.ai;
  return (
    <details className="mt-3 rounded-xl border border-border bg-surface-muted p-3 text-xs" open>
      <summary className="cursor-pointer text-sm font-semibold">SEOレポート(直近のリライト)</summary>
      <div className="mt-2 flex flex-col gap-3">
        <div>
          <p className="font-semibold">使用したキーワード</p>
          <p className="text-foreground-muted">{report.keywords.map((k) => k.keyword).join(" / ") || "(なし)"}</p>
        </div>
        <p className="text-foreground-muted">
          サジェスト {report.suggestCount}件(需要あり {report.demandCount}件) ・ 競合 {report.competitorPages.filter((p) => p.ok).length}/
          {report.competitorPages.length}件 ・ Search Console: {GSC_LABELS[report.gsc.status]}
          {report.gsc.status === "ok" ? `(${report.gsc.totalRows}クエリ。惜しいクエリ${report.gsc.nearMiss}件・CTR低${report.gsc.lowCtr}件)` : ""}
        </p>
        {report.gsc.reason && <p className="text-foreground-muted">{report.gsc.reason}</p>}
        {report.warnings.map((w) => (
          <p key={w} className="font-semibold text-accent-dark">
            ⚠ {w}
          </p>
        ))}
        {!report.protection.ok && <p className="font-semibold text-red-600">収益導線の欠落: {report.protection.missing.join("、")}</p>}
        {report.protection.ok && <p className="text-green-700">収益導線(URL・ショートコード)はすべて保たれています。</p>}
        {report.protection.missingNumbers.length > 0 && (
          <p className="text-accent-dark">⚠ 元記事にあった数字が見当たりません: {report.protection.missingNumbers.join("、")}</p>
        )}

        {ai && ai.changes.length > 0 && (
          <div>
            <p className="font-semibold">変更点(何を補うために、どこへ何を追記したか)</p>
            <ul className="mt-1 flex flex-col gap-1">
              {ai.changes.map((c, i) => (
                <li key={i} className="rounded-lg border border-border bg-surface p-2">
                  <span className="font-semibold">[{c.basis}]</span> {c.reference}
                  <br />
                  <span className="text-foreground-muted">
                    {c.location} → {c.action}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {report.meta && [report.meta.title, report.meta.description].map((d) =>
          d ? (
            <div key={d.field} className="rounded-lg border border-border bg-surface p-2">
              <p className="font-semibold">
                {d.field === "metaTitle" ? "タイトル(検索結果の表示)" : "メタディスクリプション"}:{" "}
                {d.applied ? (report.metaApplied ? "自動で更新しました" : "更新案(反映していません)") : "変更なし"}
              </p>
              {d.applied && (
                <p className="mt-1 break-words">
                  <span className="text-foreground-muted">変更前: {d.before || "(未設定)"}</span>
                  <br />
                  変更後: {d.after}
                </p>
              )}
              <p className="mt-1 text-foreground-muted">{d.reason}</p>
            </div>
          ) : null
        )}
        {ai && ai.titleSuggestions.length > 0 && (
          <div>
            <p className="font-semibold">タイトル案(AIの全候補)</p>
            <ul className="list-disc pl-5">{ai.titleSuggestions.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
        )}
        {ai && ai.metaDescriptionSuggestions.length > 0 && (
          <div>
            <p className="font-semibold">メタディスクリプション案(AIの全候補)</p>
            <ul className="list-disc pl-5">{ai.metaDescriptionSuggestions.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
        )}
        {ai && ai.factChecks.length > 0 && (
          <div>
            <p className="font-semibold text-accent-dark">公開前に確認してください(今回追記した事実)</p>
            <ul className="list-disc pl-5">{ai.factChecks.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
        )}
        {ai && ai.experienceHints.length > 0 && (
          <div>
            <p className="font-semibold">体験談を足すと強くなる箇所(筆者向けの提案)</p>
            <ul className="list-disc pl-5">{ai.experienceHints.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
        )}
        {report.reportDir && <p className="text-foreground-muted">詳細データ: {report.reportDir}</p>}
      </div>
    </details>
  );
}

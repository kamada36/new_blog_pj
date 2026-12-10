import Link from "next/link";
import { IG_VARIANTS, type IgStatus } from "@/lib/instagram/format";
import type { CoverageResult } from "@/lib/instagram/store";
import { CoverageCreateButton } from "./CoverageCreateButton";

const STATUS_CLASS: Record<IgStatus, string> = {
  draft: "bg-surface-muted text-foreground-muted",
  approved: "bg-accent-soft text-accent-dark",
  publishing: "bg-accent-soft text-accent-dark",
  posted: "bg-green-50 text-green-700",
  error: "bg-red-50 text-red-600",
  skipped: "bg-surface-muted text-foreground-muted line-through",
};

/** 狭いマス(スマホ)に収まる、短い状態の名前 */
const SHORT_LABEL: Record<IgStatus, string> = { draft: "承認待ち", approved: "投稿待ち", publishing: "投稿中", posted: "投稿済み", error: "エラー", skipped: "スキップ" };

/** 下の「投稿の一覧」で、その状態の投稿を見るためのタブ(フィルター)の名前 */
const FILTER_OF: Record<IgStatus, string> = { draft: "draft", approved: "approved", publishing: "approved", posted: "posted", error: "error", skipped: "skipped" };

const PER_PAGE_LABEL = "20件ずつ";

/**
 * 記事ごとの作成状況。公開記事ごとに、3つの切り口(要点まとめ・NG→OK・Q&A)のどれを作成済みか(と、その状態)を一覧する。
 * まだ作っていない切り口は、「+ 作る」で、その場で作れる。検索・絞り込み・ページ送りは、このパネル専用のURLの値(cq・cm・cp)で行う。
 */
export function CoveragePanel({
  result,
  q,
  missingOnly,
  page,
  perPage,
  keep,
  modelId,
}: {
  result: CoverageResult;
  q: string;
  missingOnly: boolean;
  page: number;
  perPage: number;
  /** 下の一覧のURLの値(filter・page)。このパネルの操作で消えないよう、引き継ぐ */
  keep: { filter: string; page: number };
  modelId: string;
}) {
  const totalPages = Math.max(1, Math.ceil(result.total / perPage));
  const href = (next: { q?: string; missing?: boolean; page?: number }) => {
    const search = new URLSearchParams();
    search.set("filter", keep.filter);
    if (keep.page > 1) search.set("page", String(keep.page));
    const nq = next.q ?? q;
    if (nq) search.set("cq", nq);
    if (next.missing ?? missingOnly) search.set("cm", "1");
    if (next.page && next.page > 1) search.set("cp", String(next.page));
    return `/admin/instagram?${search.toString()}#coverage`;
  };

  return (
    <section id="coverage" className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">4. 記事ごとの作成状況</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        公開中の記事ごとに、3つの切り口をどこまで作ったかを一覧します(新しい記事から)。状態のラベルを押すと、下の一覧で、その状態の投稿を見られます。「+ 作る」で、その記事をその切り口で、いま使うAIモデルのまま作れます。
      </p>

      <p className="mt-2 text-xs">
        公開{result.totalArticles}件のうち、<strong>{result.articlesWithMissing}件</strong>に、まだ作っていない切り口があります。
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <nav className="flex gap-1.5 text-xs">
          {[
            { label: "すべて", missing: false },
            { label: "未作成あり", missing: true },
          ].map((f) => (
            <Link
              key={f.label}
              href={href({ missing: f.missing })}
              className={`rounded-full border px-3 py-1 font-semibold ${
                f.missing === missingOnly ? "border-accent bg-accent-soft text-accent-dark" : "border-border hover:border-accent hover:text-accent-dark"
              }`}
            >
              {f.label}
            </Link>
          ))}
        </nav>
        <form action="/admin/instagram/" method="get" className="flex flex-1 gap-2">
          <input type="hidden" name="filter" value={keep.filter} />
          {keep.page > 1 && <input type="hidden" name="page" value={keep.page} />}
          {missingOnly && <input type="hidden" name="cm" value="1" />}
          <input
            type="search"
            name="cq"
            defaultValue={q}
            placeholder="記事タイトルで検索"
            className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-base outline-none focus:border-accent sm:text-sm"
          />
          <button type="submit" className="shrink-0 rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark">
            検索
          </button>
        </form>
      </div>
      <p className="mt-3 text-xs text-foreground-muted">
        {result.total}件({PER_PAGE_LABEL})
      </p>

      {result.rows.length === 0 ? (
        <p className="mt-3 rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-foreground-muted">該当する記事はありません。</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-3">
          {result.rows.map((row) => (
            <li key={row.articleId} className="rounded-xl border border-border p-3">
              <p className="text-sm font-bold leading-snug">{row.title}</p>
              <div className="mt-2 grid grid-cols-3 gap-2">
                {IG_VARIANTS.map((v) => {
                  const cell = row.cells[v.variant];
                  return (
                    <div key={v.variant} className="min-w-0">
                      <p className="mb-1 truncate text-[11px] font-semibold text-foreground-muted">{v.label}</p>
                      {cell ? (
                        <Link
                          href={`/admin/instagram?filter=${FILTER_OF[cell.status]}#posts`}
                          className={`block rounded-full px-2 py-1 text-center text-xs font-bold ${STATUS_CLASS[cell.status]}`}
                        >
                          {SHORT_LABEL[cell.status]}
                        </Link>
                      ) : (
                        <CoverageCreateButton articleId={row.articleId} title={row.title} variant={v.variant} variantLabel={v.label} modelId={modelId} />
                      )}
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}

      {totalPages > 1 && (
        <nav className="mt-4 flex items-center justify-center gap-4 text-sm">
          {page > 1 ? (
            <Link href={href({ page: page - 1 })} className="text-accent-dark hover:underline">
              ← 前へ
            </Link>
          ) : (
            <span className="text-foreground-muted">← 前へ</span>
          )}
          <span className="text-foreground-muted">
            {page} / {totalPages}
          </span>
          {page < totalPages ? (
            <Link href={href({ page: page + 1 })} className="text-accent-dark hover:underline">
              次へ →
            </Link>
          ) : (
            <span className="text-foreground-muted">次へ →</span>
          )}
        </nav>
      )}
    </section>
  );
}

"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ModelSelect } from "@/components/admin/ai/ModelSelect";
import { IG_VARIANTS } from "@/lib/instagram/format";
import { pickInstagramCandidatesAction } from "./actions";
import { createDraftWithImages, friendlyError } from "./stagedClient";

const BUTTON =
  "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY_BUTTON =
  "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";
const INPUT = "rounded-lg border border-border bg-surface px-3 py-1.5 text-base outline-none sm:text-sm focus:border-accent";

type ArticleOption = { id: string; title: string; usedVariants: number[] };

/**
 * 台本とスライド画像を作る。おまかせ(使った回数が少ない記事から順に、数件)と、記事・切り口を選んで1件、の2通り。
 * 1件ずつ(AIと画像の処理で数十秒かかるため)サーバーへ依頼する。
 */
export function GeneratePanel({ articles, defaultModel }: { articles: ArticleOption[]; defaultModel: string }) {
  const router = useRouter();
  const [count, setCount] = useState(3);
  const [modelId, setModelId] = useState(defaultModel);
  const [articleId, setArticleId] = useState("");
  const [variant, setVariant] = useState(1);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [failures, setFailures] = useState<string[]>([]);
  const stopRef = useRef(false);

  const selected = articles.find((a) => a.id === articleId);

  async function runAuto() {
    if (running) return;
    setRunning(true);
    setError("");
    setFailures([]);
    stopRef.current = false;
    const failed: string[] = [];
    const excludeIds: string[] = [];
    let made = 0;
    try {
      const picked = await pickInstagramCandidatesAction({ count, excludeArticleIds: [] });
      if (!picked.ok) {
        setError(picked.error);
        return;
      }
      if (picked.candidates.length === 0) setError("作れる記事が残っていません(すべての記事で、3つの切り口を作成済みです)。");
      for (const [i, candidate] of picked.candidates.entries()) {
        if (stopRef.current) break;
        const head = `${i + 1}/${picked.candidates.length}件目「${candidate.title}」: `;
        const result = await createDraftWithImages({ articleId: candidate.articleId, variant: candidate.variant, modelId }, (m) => setProgress(head + m));
        excludeIds.push(candidate.articleId);
        if (result.ok) made++;
        else failed.push(`「${candidate.title}」: ${result.error}`);
        setFailures([...failed]);
      }
      setProgress(made > 0 ? `${made}件作成しました。「承認待ち」で確認してください。` : "");
    } catch (e) {
      setError(friendlyError(e, "作成に失敗しました。"));
    } finally {
      setRunning(false);
      router.refresh();
    }
  }

  async function runManual() {
    if (running || !articleId) return;
    setRunning(true);
    setError("");
    setFailures([]);
    setProgress("作成を始めています…");
    try {
      const result = await createDraftWithImages({ articleId, variant, modelId }, setProgress);
      if (!result.ok) setError(result.error);
      else setProgress("作成しました。「承認待ち」で確認してください。");
    } catch (e) {
      setError(friendlyError(e, "作成に失敗しました。"));
    } finally {
      setRunning(false);
      router.refresh();
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">3. 台本とスライドを作る</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        記事の内容から、AIが台本(表紙の見出し・スライドの文・キャプション)を作り、レジサンとアイコのスライド画像に仕上げます。1記事につき、切り口の違う3パターン(
        {IG_VARIANTS.map((v) => v.label).join(" / ")})を作れます。作ったものは「承認待ち」になり、承認するまで投稿されません。AIの利用料がかかります(1件あたり数円以下)。
      </p>

      <div className="mt-3 max-w-md">
        <ModelSelect label="今回使うAIモデル" value={modelId} onChange={setModelId} disabled={running} hint="標準は、上の設定のモデル。ここで変えると、今回だけそのモデルで作ります。" />
      </div>

      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="text-xs">
          <span className="font-semibold">おまかせで作る件数</span>
          <select value={count} onChange={(e) => setCount(Number(e.target.value))} className={`${INPUT} mt-1 block`} disabled={running}>
            {[1, 2, 3, 5, 7, 10].map((n) => (
              <option key={n} value={n}>
                {n}件
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={runAuto} disabled={running} className={PRIMARY_BUTTON}>
          {running ? "作成中…" : "おまかせで作る"}
        </button>
        {running && (
          <button type="button" onClick={() => (stopRef.current = true)} className={BUTTON}>
            停止(いまの1件が終わったら止まります)
          </button>
        )}
      </div>
      <p className="mt-1 text-xs text-foreground-muted">使った切り口が少ない記事から、新しい記事を優先して選びます。</p>

      <details className="mt-4">
        <summary className="cursor-pointer text-xs font-semibold text-accent-dark">記事と切り口を選んで作る</summary>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="min-w-[16rem] flex-1 text-xs">
            <span className="font-semibold">記事</span>
            <select value={articleId} onChange={(e) => setArticleId(e.target.value)} className={`${INPUT} mt-1 block w-full`} disabled={running}>
              <option value="">選んでください</option>
              {articles.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                  {a.usedVariants.length > 0 ? `(作成済み ${a.usedVariants.length}/3)` : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            <span className="font-semibold">切り口</span>
            <select value={variant} onChange={(e) => setVariant(Number(e.target.value))} className={`${INPUT} mt-1 block`} disabled={running}>
              {IG_VARIANTS.map((v) => (
                <option key={v.variant} value={v.variant} disabled={selected?.usedVariants.includes(v.variant)}>
                  {v.label}
                  {selected?.usedVariants.includes(v.variant) ? "(作成済み)" : ""}
                </option>
              ))}
            </select>
          </label>
          <button type="button" onClick={runManual} disabled={running || !articleId} className={BUTTON}>
            この記事で作る
          </button>
        </div>
      </details>

      {progress && <p className="mt-3 text-xs text-foreground-muted">{progress}</p>}
      {error && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">{error}</p>}
      {failures.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1 text-xs text-red-600">
          {failures.map((f, i) => (
            <li key={i}>⚠ {f}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

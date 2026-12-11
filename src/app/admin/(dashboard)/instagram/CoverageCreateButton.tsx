"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createDraftWithImages, friendlyError } from "./stagedClient";

/**
 * 「記事ごとの作成状況」の、まだ作っていない切り口のマス。押すと、その記事をその切り口で作る(AIの利用料がかかる)。
 * 作成には数十秒かかる。終わると一覧が更新される。
 */
export function CoverageCreateButton({ articleId, title, variant, variantLabel, modelId }: { articleId: string; title: string; variant: number; variantLabel: string; modelId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");

  async function create() {
    if (busy) return;
    if (!window.confirm(`「${title}」を、「${variantLabel}」で作成します(AIの利用料がかかります)。よろしいですか?`)) return;
    setBusy(true);
    setError("");
    try {
      const result = await createDraftWithImages({ articleId, variant, modelId }, setProgress);
      if (!result.ok) setError(result.error);
      router.refresh();
    } catch (e) {
      setError(friendlyError(e, "作成に失敗しました。"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-stretch gap-1">
      <button
        type="button"
        onClick={create}
        disabled={busy}
        className="rounded-full border border-dashed border-border px-2 py-1 text-xs font-semibold text-foreground-muted hover:border-accent hover:text-accent-dark disabled:opacity-60"
      >
        {busy ? "作成中…" : "+ 作る"}
      </button>
      {busy && progress && <p className="text-[11px] leading-snug text-foreground-muted">{progress}</p>}
      {error && <p className="text-[11px] leading-snug text-red-600">{error}</p>}
    </div>
  );
}

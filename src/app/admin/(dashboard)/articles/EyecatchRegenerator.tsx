"use client";

import { useState } from "react";
import Image from "next/image";
import { regenerateEyecatchAction } from "../generate/actions";
import { EYECATCH_IMAGE_COST_USD } from "@/lib/ai/costs";
import { adoptArticleEyecatchAction, planArticleEyecatchAction, type EyecatchCharacterMode } from "./eyecatchActions";

const BUTTON =
  "rounded-full border border-border px-3 py-1 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY_BUTTON =
  "rounded-full bg-accent px-3 py-1 text-xs font-semibold text-accent-contrast hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50";

type Step = "idle" | "planning" | "planned" | "generating" | "preview" | "adopting";

/**
 * 作成済みの記事のアイキャッチ画像を、AIで作り直す(記事の編集画面)。
 * プロンプトを作る(文章生成のみ) → 内容を確認・編集 → 画像を生成(約$0.07) → プレビュー → 気に入れば採用、の順に進める。
 * 採用するまで、記事のアイキャッチは変わらない。
 */
export function EyecatchRegenerator({
  articleId,
  currentUrl,
  onAdopted,
}: {
  articleId: string;
  currentUrl: string | null;
  onAdopted: (url: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("idle");
  const [characters, setCharacters] = useState<EyecatchCharacterMode>("auto");
  const [prompt, setPrompt] = useState("");
  const [summary, setSummary] = useState("");
  const [candidateUrl, setCandidateUrl] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "error" | "ok"; text: string } | null>(null);

  const busy = step === "planning" || step === "generating" || step === "adopting";

  async function handlePlan() {
    setStep("planning");
    setMessage(null);
    const result = await planArticleEyecatchAction({ articleId, characters });
    if (!result.ok) {
      setStep(prompt ? "planned" : "idle");
      setMessage({ kind: "error", text: result.error });
      return;
    }
    const { plan } = result;
    setPrompt(plan.prompt);
    setSummary(
      `題材: ${plan.hook || "(なし)"} / 構図: ${plan.compositionId} / 画材: ${plan.mediumId} / キャラクター: ${plan.characterIds.length ? plan.characterIds.join("・") : "なし"}`
    );
    setStep("planned");
  }

  async function handleGenerate() {
    if (!prompt.trim()) return;
    setStep("generating");
    setMessage(null);
    // articleId は渡さない(渡すと、生成と同時に記事のアイキャッチが差し替わってしまう)
    const result = await regenerateEyecatchAction({ prompt });
    if (!result.ok) {
      setStep("planned");
      setMessage({ kind: "error", text: result.error });
      return;
    }
    setCandidateUrl(result.imageUrl);
    setStep("preview");
  }

  async function handleAdopt() {
    if (!candidateUrl) return;
    setStep("adopting");
    setMessage(null);
    const result = await adoptArticleEyecatchAction({ articleId, imageUrl: candidateUrl });
    if (!result.ok) {
      setStep("preview");
      setMessage({ kind: "error", text: result.error });
      return;
    }
    onAdopted(result.imageUrl);
    setMessage({ kind: "ok", text: "アイキャッチを差し替えました。" });
    setCandidateUrl(null);
    setStep("idle");
    setPrompt("");
    setSummary("");
    setOpen(false);
  }

  function handleDiscard() {
    setCandidateUrl(null);
    setStep("planned");
    setMessage(null);
  }

  if (!open) {
    return (
      <div className="mt-2">
        <button type="button" onClick={() => setOpen(true)} className={BUTTON}>
          AIでアイキャッチを作り直す
        </button>
        {message?.kind === "ok" && <p className="mt-1 text-xs text-accent-dark">{message.text}</p>}
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-xl border border-border p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground-muted">AIでアイキャッチを作り直す</p>
        <button type="button" onClick={() => setOpen(false)} disabled={busy} className="text-xs text-foreground-muted hover:text-accent-dark disabled:opacity-50">
          閉じる
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <label className="font-semibold text-foreground-muted" htmlFor="eyecatch-characters">
          キャラクター
        </label>
        <select
          id="eyecatch-characters"
          value={characters}
          onChange={(e) => setCharacters(e.target.value as EyecatchCharacterMode)}
          disabled={busy}
          className="rounded-lg border border-border bg-surface px-2 py-1 text-xs outline-none focus:border-accent"
        >
          <option value="auto">自動(一定の確率で登場)</option>
          <option value="with">登場させる</option>
          <option value="without">登場させない</option>
        </select>
        <button type="button" onClick={handlePlan} disabled={busy || step === "preview"} className={BUTTON}>
          {step === "planning" ? "作成中…" : prompt ? "プロンプトを作り直す" : "記事の内容からプロンプトを作る"}
        </button>
      </div>

      {prompt && (
        <div className="mt-3">
          {summary && <p className="text-xs text-foreground-muted">{summary}</p>}
          <label className="mt-2 block text-xs font-semibold text-foreground-muted">画像生成プロンプト(英語。編集できます)</label>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={5}
            disabled={busy || step === "preview"}
            className="mt-1 w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={handleGenerate}
            disabled={busy || step === "preview" || !prompt.trim()}
            className={`${PRIMARY_BUTTON} mt-2`}
          >
            {step === "generating" ? "画像を生成中…(30秒ほどかかります)" : `画像を生成(約$${EYECATCH_IMAGE_COST_USD})`}
          </button>
        </div>
      )}

      {candidateUrl && (
        <div className="mt-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <p className="text-xs font-semibold text-foreground-muted">現在のアイキャッチ</p>
              <div className="relative mt-1 aspect-[16/9] w-full overflow-hidden rounded-lg bg-surface-muted">
                {currentUrl ? (
                  <Image src={currentUrl} alt="" fill className="object-cover" unoptimized />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-foreground-muted">未設定</div>
                )}
              </div>
            </div>
            <div>
              <p className="text-xs font-semibold text-foreground-muted">新しい画像</p>
              <div className="relative mt-1 aspect-[16/9] w-full overflow-hidden rounded-lg bg-surface-muted">
                <Image src={candidateUrl} alt="" fill className="object-cover" unoptimized />
              </div>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" onClick={handleAdopt} disabled={busy} className={PRIMARY_BUTTON}>
              {step === "adopting" ? "差し替え中…" : "この画像を採用する"}
            </button>
            <button type="button" onClick={handleGenerate} disabled={busy} className={BUTTON}>
              もう一度生成(約${EYECATCH_IMAGE_COST_USD})
            </button>
            <button type="button" onClick={handleDiscard} disabled={busy} className={BUTTON}>
              使わない
            </button>
          </div>
          <p className="mt-1 text-xs text-foreground-muted">
            採用するまで、記事のアイキャッチは変わりません。使わなかった画像は、メディアライブラリに残ります。
          </p>
        </div>
      )}

      {message?.kind === "error" && <p className="mt-2 text-xs text-red-600">{message.text}</p>}
    </div>
  );
}

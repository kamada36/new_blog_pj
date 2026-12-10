"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ModelSelect } from "@/components/admin/ai/ModelSelect";
import {
  CAPTION_GUIDE_MAX,
  COVER_FONTS,
  CTA_TEXT_LIMITS,
  DEFAULT_AI_MODEL,
  DEFAULT_CAPTION_GUIDE,
  DEFAULT_COVER_FONT,
  DEFAULT_CTA_TEXTS,
  type CtaTexts,
  type InstagramContentSettings,
} from "@/lib/instagram/options";
import { countChars } from "@/lib/instagram/format";
import { saveInstagramContentSettingsAction } from "./actions";

const PRIMARY_BUTTON =
  "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";
const BUTTON =
  "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const INPUT = "mt-1 w-full rounded-lg border border-border bg-surface px-3 py-1.5 text-base outline-none sm:text-sm focus:border-accent";

/** 最後のスライドの固定文言の欄(キー・名前・説明)。空欄は標準の文言。 */
const CTA_FIELDS: { key: keyof InstagramContentSettings; textKey: keyof CtaTexts; label: string; help: string }[] = [
  { key: "ctaHeadline", textKey: "headline", label: "大きな見出し", help: "最後のスライドの一番上の大きな文字" },
  { key: "ctaPill", textKey: "pill", label: "見出しの下の帯", help: "リンクへの案内。Instagramの画像のリンクは押せないため、プロフィールのリンクへ誘う文言にする" },
  { key: "ctaHost", textKey: "host", label: "サイトのドメイン表示", help: "帯の下に出す小さな文字" },
  { key: "recapTitle", textKey: "recapTitle", label: "まとめ枠の見出し", help: "要点の振り返りの枠の、見出し" },
  { key: "recapNote", textKey: "recapNote", label: "まとめ枠の一言", help: "まとめ枠の見出しの横の、小さな一言" },
  { key: "footerText", textKey: "footer", label: "一番下の帯の文言", help: "保存を促す一言など" },
];

function Counter({ value, max }: { value: string; max: number }) {
  const n = countChars(value);
  return <span className={n > max ? "font-bold text-red-600" : "font-normal text-foreground-muted"}>{n}/{max}字</span>;
}

/**
 * スライド・キャプション・AIモデルの設定。空欄は「標準を使う」。
 * 画像の見た目が変わる設定(フォント・アカウント名・固定文言)を変えると、作成済みの投稿は「画像が最新ではありません」になり、
 * 「画像を作り直す」で反映する。キャプションの案内文とAIモデルは、これから作る投稿に使う(作成済みのものは変わらない)。
 */
export function SettingsPanel({
  initial,
  profileHandles,
}: {
  initial: InstagramContentSettings;
  /** プロフィールに登録されているアカウント名(空欄のときに使われるもの) */
  profileHandles: { x?: string; threads?: string };
}) {
  const router = useRouter();
  const [v, setV] = useState<InstagramContentSettings>({
    ...initial,
    aiModel: initial.aiModel || DEFAULT_AI_MODEL,
    coverFont: initial.coverFont || DEFAULT_COVER_FONT,
  });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const set = <K extends keyof InstagramContentSettings>(key: K, value: InstagramContentSettings[K]) => setV((prev) => ({ ...prev, [key]: value }));
  const font = COVER_FONTS.find((f) => f.id === v.coverFont);

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await saveInstagramContentSettingsAction(v);
      if (!result.ok) setMessage({ kind: "error", text: result.error });
      else {
        setMessage({ kind: "ok", text: "保存しました。見た目に関わる設定を変えた場合は、作成済みの投稿の「画像を作り直す」で反映してください。" });
        router.refresh();
      }
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : "保存に失敗しました。" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">2. スライド・キャプション・AIの設定</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        空欄は、標準の設定を使います。フォント・アカウント名・固定文言を変えると、作成済みの投稿は「画像が最新ではありません」と表示されるので、「画像を作り直す」で反映します。AIモデルとキャプションの案内文は、これから作る投稿に使います。
      </p>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="flex flex-col gap-4">
          <ModelSelect
            label="台本をつくるAIモデル(標準)"
            value={v.aiModel}
            onChange={(id) => set("aiModel", id)}
            disabled={busy}
            hint="作成時に、そのつど別のモデルを選んで、結果を比べることもできます。Claudeのモデルは、ANTHROPIC_API_KEY の設定が必要です。"
          />
          <label className="block text-xs">
            <span className="font-semibold">表紙の見出しのフォント</span>
            <select value={v.coverFont} onChange={(e) => set("coverFont", e.target.value)} disabled={busy} className={INPUT}>
              {COVER_FONTS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-foreground-muted">{font?.note}</span>
          </label>
        </div>

        <fieldset className="rounded-lg border border-border p-3">
          <legend className="px-1 text-xs font-bold">最後のスライドのSNSアカウント名</legend>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={v.showSocials} onChange={(e) => set("showSocials", e.target.checked)} disabled={busy} />
            XとThreadsのアカウント名を載せる
          </label>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <label className="block text-xs">
              <span className="font-semibold">X</span>
              <input value={v.xHandle} onChange={(e) => set("xHandle", e.target.value)} disabled={busy || !v.showSocials} placeholder={profileHandles.x ? `空欄: プロフィールの ${profileHandles.x}` : "@名前 または URL"} className={INPUT} />
            </label>
            <label className="block text-xs">
              <span className="font-semibold">Threads</span>
              <input value={v.threadsHandle} onChange={(e) => set("threadsHandle", e.target.value)} disabled={busy || !v.showSocials} placeholder={profileHandles.threads ? `空欄: プロフィールの ${profileHandles.threads}` : "@名前 または URL"} className={INPUT} />
            </label>
          </div>
          <p className="mt-2 text-xs text-foreground-muted">
            空欄のときは、管理画面のプロフィール(X・ThreadsのURL)から取ります。文字だけを載せ、XやThreadsのロゴは使いません。
          </p>
        </fieldset>
      </div>

      <fieldset className="mt-4 rounded-lg border border-border p-3">
        <legend className="px-1 text-xs font-bold">最後のスライドの固定文言</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {CTA_FIELDS.map((f) => (
            <label key={f.key} className="block text-xs">
              <span className="flex justify-between font-semibold">
                {f.label}
                <Counter value={(v[f.key] as string) || DEFAULT_CTA_TEXTS[f.textKey]} max={CTA_TEXT_LIMITS[f.textKey]} />
              </span>
              <input value={v[f.key] as string} onChange={(e) => set(f.key, e.target.value as never)} disabled={busy} placeholder={DEFAULT_CTA_TEXTS[f.textKey]} maxLength={CTA_TEXT_LIMITS[f.textKey]} className={INPUT} />
              <span className="mt-1 block text-foreground-muted">{f.help}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <label className="mt-4 block text-xs">
        <span className="flex justify-between font-semibold">
          キャプション末尾の案内文
          <Counter value={v.captionGuide || DEFAULT_CAPTION_GUIDE} max={CAPTION_GUIDE_MAX} />
        </span>
        <textarea value={v.captionGuide} onChange={(e) => set("captionGuide", e.target.value)} disabled={busy} rows={3} placeholder={DEFAULT_CAPTION_GUIDE} maxLength={CAPTION_GUIDE_MAX} className={INPUT} />
        <span className="mt-1 block text-foreground-muted">
          本文とハッシュタグの間に入ります。{"{title}"} は、記事のタイトルに置き換わります。これから作る投稿に使います(作成済みの投稿は、キャプションを直接編集してください)。
        </span>
      </label>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" onClick={save} disabled={busy} className={PRIMARY_BUTTON}>
          {busy ? "保存中…" : "設定を保存"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            setV({ aiModel: DEFAULT_AI_MODEL, xHandle: "", threadsHandle: "", showSocials: true, coverFont: DEFAULT_COVER_FONT, ctaHeadline: "", ctaPill: "", ctaHost: "", recapTitle: "", recapNote: "", footerText: "", captionGuide: "" })
          }
          className={BUTTON}
        >
          入力を標準に戻す
        </button>
        <span className="text-xs text-foreground-muted">「標準に戻す」は、画面の入力を戻すだけです。保存すると反映されます。</span>
      </div>

      {message && (
        <p className={`mt-3 rounded-lg px-3 py-2 text-xs ${message.kind === "ok" ? "bg-accent-soft text-accent-dark" : "bg-red-50 text-red-600"}`}>{message.text}</p>
      )}
    </section>
  );
}

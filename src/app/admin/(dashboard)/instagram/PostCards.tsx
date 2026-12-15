"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { EMOTIONS } from "@/lib/ai/emotions";
import { MODELS, getModel } from "@/lib/ai/models";
import { CAPTION_MAX_CHARS, countChars, IG_STATUS_LABELS, igVariantLabel, isIgStatus, type IgStatus } from "@/lib/instagram/format";
import { type InstagramScript, type InstagramSlide } from "@/lib/instagram/script";
import {
  approveInstagramAction,
  deleteInstagramAction,
  publishInstagramNowAction,
  rescheduleInstagramAction,
  retryInstagramAction,
  revertInstagramToDraftAction,
  skipInstagramAction,
  unapproveInstagramAction,
} from "./actions";
import { friendlyError, regenerateWithImages, renderAllPages, saveEditWithImages } from "./stagedClient";

export interface InstagramPostRow {
  id: string;
  title: string;
  articleUrl: string;
  variant: number;
  status: string;
  script: InstagramScript | null;
  caption: string;
  slideUrls: string[];
  /** 台本と画像が合っていない(画像の描き直しが必要) */
  stale: boolean;
  scheduledLabel: string | null;
  /** 日本時間の "yyyy-MM-ddTHH:mm"(日時の入力欄の値) */
  scheduledInput: string;
  postedLabel: string | null;
  permalink: string | null;
  errorMessage: string | null;
  attempts: number;
  /** この台本を作ったAIモデルのID */
  aiModel: string | null;
}

const BUTTON =
  "rounded-full border border-border px-3 py-1 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY_BUTTON =
  "rounded-full bg-accent px-3 py-1 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";
const DANGER_BUTTON = "rounded-full border border-red-200 px-3 py-1 text-xs font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50";
const INPUT = "w-full rounded-lg border border-border bg-surface px-3 py-1.5 text-base outline-none sm:text-sm focus:border-accent";

const STATUS_CLASS: Record<IgStatus, string> = {
  draft: "bg-surface-muted text-foreground-muted",
  approved: "bg-accent-soft text-accent-dark",
  publishing: "bg-accent-soft text-accent-dark",
  posted: "bg-green-50 text-green-700",
  error: "bg-red-50 text-red-600",
  skipped: "bg-surface-muted text-foreground-muted",
};

const EMOTION_LABELS: Record<string, string> = {
  normal: "ふつう",
  happy: "うれしい",
  sad: "しょんぼり",
  worried: "心配",
  surprised: "おどろき",
  crying: "泣き",
  exasperated: "あきれ",
  blank: "ぽかん",
  wink: "ウインク",
  annoyed: "むっと",
};

type Result = { ok: true } | { ok: false; error: string };

// ─── 台本の編集 ──────────────────────────────────────────────────────────

function TextField({ label, value, max, onChange, multiline }: { label: string; value: string; max: number; onChange: (v: string) => void; multiline?: boolean }) {
  const over = countChars(value) > max;
  return (
    <label className="block text-xs">
      <span className="flex justify-between font-semibold">
        {label}
        <span className={over ? "font-bold text-red-600" : "font-normal text-foreground-muted"}>
          {countChars(value)}/{max}字
        </span>
      </span>
      {multiline ? (
        <textarea value={value} onChange={(e) => onChange(e.target.value)} rows={2} className={`${INPUT} mt-1`} />
      ) : (
        <input value={value} onChange={(e) => onChange(e.target.value)} className={`${INPUT} mt-1`} />
      )}
    </label>
  );
}

function EmotionSelect({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="block text-xs">
      <span className="font-semibold">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={`${INPUT} mt-1`}>
        {EMOTIONS.map((e) => (
          <option key={e} value={e}>
            {EMOTION_LABELS[e] ?? e}
          </option>
        ))}
      </select>
    </label>
  );
}

const LIMITS = {
  hookTitle: 26,
  hookSub: 34,
  heading: 22,
  bullet: 34,
  aikoLine: 34,
  resilientLine: 46,
  recap: 30,
  ng: 48,
  question: 46,
  answer: 76,
  cta: 40,
};

function SlideEditor({ index, slide, onChange }: { index: number; slide: InstagramSlide; onChange: (next: InstagramSlide) => void }) {
  const title = `スライド${index + 2}`;
  if (slide.type === "point") {
    return (
      <fieldset className="rounded-lg border border-border p-3">
        <legend className="px-1 text-xs font-bold">{title}(要点)</legend>
        <div className="flex flex-col gap-2">
          <TextField label="見出し" value={slide.heading} max={LIMITS.heading} onChange={(v) => onChange({ ...slide, heading: v })} />
          {slide.bullets.map((b, i) => (
            <TextField key={i} label={`箇条書き${i + 1}`} value={b} max={LIMITS.bullet} onChange={(v) => onChange({ ...slide, bullets: slide.bullets.map((x, j) => (j === i ? v : x)) })} />
          ))}
          <div className="flex gap-2">
            {slide.bullets.length < 3 && (
              <button type="button" className={BUTTON} onClick={() => onChange({ ...slide, bullets: [...slide.bullets, "新しい項目"] })}>
                項目を足す
              </button>
            )}
            {slide.bullets.length > 2 && (
              <button type="button" className={BUTTON} onClick={() => onChange({ ...slide, bullets: slide.bullets.slice(0, -1) })}>
                最後の項目を消す
              </button>
            )}
          </div>
          <DialogueFields slide={slide} onChange={onChange} />
        </div>
      </fieldset>
    );
  }
  if (slide.type === "compare") {
    return (
      <fieldset className="rounded-lg border border-border p-3">
        <legend className="px-1 text-xs font-bold">{title}(NG→OK)</legend>
        <div className="flex flex-col gap-2">
          <TextField label="テーマ" value={slide.heading} max={LIMITS.heading} onChange={(v) => onChange({ ...slide, heading: v })} />
          <TextField label="NGの例" value={slide.ng} max={LIMITS.ng} onChange={(v) => onChange({ ...slide, ng: v })} multiline />
          <TextField label="OKの例" value={slide.ok} max={LIMITS.ng} onChange={(v) => onChange({ ...slide, ok: v })} multiline />
          <DialogueFields slide={slide} onChange={onChange} />
        </div>
      </fieldset>
    );
  }
  return (
    <fieldset className="rounded-lg border border-border p-3">
      <legend className="px-1 text-xs font-bold">{title}(Q&amp;A)</legend>
      <div className="flex flex-col gap-2">
        <TextField label="アイコの質問" value={slide.question} max={LIMITS.question} onChange={(v) => onChange({ ...slide, question: v })} />
        <EmotionSelect label="アイコの表情" value={slide.questionEmotion} onChange={(v) => onChange({ ...slide, questionEmotion: v })} />
        <TextField label="レジサンの答え" value={slide.answer} max={LIMITS.answer} onChange={(v) => onChange({ ...slide, answer: v })} multiline />
        <EmotionSelect label="レジサンの表情" value={slide.answerEmotion} onChange={(v) => onChange({ ...slide, answerEmotion: v })} />
      </div>
    </fieldset>
  );
}

/** 要点・NG→OK のスライドの掛け合い: アイコの一言(疑問・本音)→ レジサンの一言(整理・判断基準・次の一歩) */
function DialogueFields({ slide, onChange }: { slide: Extract<InstagramSlide, { type: "point" | "compare" }>; onChange: (next: InstagramSlide) => void }) {
  return (
    <div className="grid gap-2 sm:grid-cols-[8rem_1fr]">
      <EmotionSelect label="アイコの表情" value={slide.aiko.emotion} onChange={(v) => onChange({ ...slide, aiko: { ...slide.aiko, emotion: v } })} />
      <TextField label="アイコの一言(疑問・本音)" value={slide.aiko.line} max={LIMITS.aikoLine} onChange={(v) => onChange({ ...slide, aiko: { ...slide.aiko, line: v } })} />
      <EmotionSelect label="レジサンの表情" value={slide.resilient.emotion} onChange={(v) => onChange({ ...slide, resilient: { ...slide.resilient, emotion: v } })} />
      <TextField label="レジサンの一言(判断基準・次の一歩)" value={slide.resilient.line} max={LIMITS.resilientLine} onChange={(v) => onChange({ ...slide, resilient: { ...slide.resilient, line: v } })} />
    </div>
  );
}

function Editor({ post, onDone, onError }: { post: InstagramPostRow; onDone: () => void; onError: (message: string) => void }) {
  const [script, setScript] = useState<InstagramScript>(() => structuredClone(post.script!));
  const [caption, setCaption] = useState(post.caption);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");

  async function save() {
    setBusy(true);
    try {
      const result = await saveEditWithImages({ id: post.id, script, caption }, setProgress);
      if (!result.ok) return onError(result.error);
      onDone();
    } catch (e) {
      onError(friendlyError(e, "保存に失敗しました。"));
    } finally {
      setBusy(false);
    }
  }

  const captionOver = countChars(caption) > CAPTION_MAX_CHARS;
  return (
    <div className="mt-3 flex flex-col gap-3 rounded-xl bg-surface-muted p-3">
      <fieldset className="rounded-lg border border-border bg-surface p-3">
        <legend className="px-1 text-xs font-bold">表紙(スライド1)</legend>
        <div className="flex flex-col gap-2">
          <TextField label="上の一言(誰に向けた話か)" value={script.hook.kicker ?? ""} max={22} onChange={(v) => setScript({ ...script, hook: { ...script.hook, kicker: v } })} />
          <TextField label="大見出し" value={script.hook.title} max={LIMITS.hookTitle} onChange={(v) => setScript({ ...script, hook: { ...script.hook, title: v } })} />
          <TextField label="色をつけて目立たせる言葉(大見出しの一部分。空なら強調なし)" value={script.hook.highlight ?? ""} max={14} onChange={(v) => setScript({ ...script, hook: { ...script.hook, highlight: v } })} />
          <TextField label="小見出し" value={script.hook.sub} max={LIMITS.hookSub} onChange={(v) => setScript({ ...script, hook: { ...script.hook, sub: v } })} />
          <div className="grid gap-2 sm:grid-cols-2">
            <EmotionSelect label="レジサンの表情" value={script.hook.resilientEmotion} onChange={(v) => setScript({ ...script, hook: { ...script.hook, resilientEmotion: v } })} />
            <EmotionSelect label="アイコの表情" value={script.hook.aikoEmotion} onChange={(v) => setScript({ ...script, hook: { ...script.hook, aikoEmotion: v } })} />
          </div>
        </div>
      </fieldset>
      {script.slides.map((slide, i) => (
        <div key={i} className="bg-surface">
          <SlideEditor index={i} slide={slide} onChange={(next) => setScript({ ...script, slides: script.slides.map((s, j) => (j === i ? next : s)) })} />
        </div>
      ))}
      <fieldset className="rounded-lg border border-border bg-surface p-3">
        <legend className="px-1 text-xs font-bold">最後のスライド</legend>
        <div className="flex flex-col gap-2">
          {(script.cta.recap ?? []).map((item, i) => (
            <TextField key={i} label={`まとめ${i + 1}(本編の要点の振り返り)`} value={item} max={LIMITS.recap} onChange={(v) => setScript({ ...script, cta: { ...script.cta, recap: (script.cta.recap ?? []).map((x, j) => (j === i ? v : x)) } })} />
          ))}
          <TextField label="レジサンの一言(保存・ブログへの誘い)" value={script.cta.line} max={LIMITS.cta} onChange={(v) => setScript({ ...script, cta: { ...script.cta, line: v } })} />
        </div>
      </fieldset>
      <label className="block text-xs">
        <span className="flex justify-between font-semibold">
          キャプション(ハッシュタグ込み)
          <span className={captionOver ? "font-bold text-red-600" : "font-normal text-foreground-muted"}>
            {countChars(caption)}/{CAPTION_MAX_CHARS}字
          </span>
        </span>
        <textarea value={caption} onChange={(e) => setCaption(e.target.value)} rows={12} className={`${INPUT} mt-1 leading-relaxed`} />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={save} disabled={busy} className={PRIMARY_BUTTON}>
          {busy ? progress || "画像を作っています…" : "保存して画像を作り直す"}
        </button>
        <button type="button" onClick={onDone} disabled={busy} className={BUTTON}>
          閉じる
        </button>
        <span className="text-xs text-foreground-muted">保存すると、承認は取り消されて「承認待ち」に戻ります。</span>
      </div>
    </div>
  );
}

// ─── 1件のカード ────────────────────────────────────────────────────────

function PostCard({
  post,
  connected,
  defaultModel,
  selected,
  onToggle,
  onNotice,
}: {
  post: InstagramPostRow;
  connected: boolean;
  defaultModel: string;
  selected: boolean;
  onToggle: () => void;
  onNotice: (notice: { kind: "ok" | "error"; text: string } | null) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [editing, setEditing] = useState(false);
  const [when, setWhen] = useState(post.scheduledInput);
  const [regenModel, setRegenModel] = useState(post.aiModel && getModel(post.aiModel) ? post.aiModel : defaultModel);

  const status: IgStatus = isIgStatus(post.status) ? post.status : "draft";
  const canEdit = status !== "posted" && status !== "publishing" && post.script !== null;
  const canApprove = status === "draft" || status === "skipped";

  async function run(task: () => Promise<Result>, okText?: string) {
    setBusy(true);
    onNotice(null);
    try {
      const result = await task();
      if (!result.ok) onNotice({ kind: "error", text: result.error });
      else if (okText) onNotice({ kind: "ok", text: okText });
      router.refresh();
    } catch (e) {
      onNotice({ kind: "error", text: friendlyError(e, "処理に失敗しました。") });
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    setBusy(true);
    onNotice(null);
    try {
      const result = await approveInstagramAction([post.id]);
      if (!result.ok) onNotice({ kind: "error", text: result.error });
      else if (result.rejected.length > 0) onNotice({ kind: "error", text: result.rejected[0].reason });
      else onNotice({ kind: "ok", text: "承認しました。「投稿待ち」で予定日時を確認できます。" });
      router.refresh();
    } catch (e) {
      onNotice({ kind: "error", text: friendlyError(e, "承認に失敗しました。") });
    } finally {
      setBusy(false);
    }
  }

  async function publishNow() {
    if (!window.confirm("いますぐInstagramへ投稿します。よろしいですか?")) return;
    setBusy(true);
    onNotice(null);
    try {
      const result = await publishInstagramNowAction(post.id);
      if (!result.ok) onNotice({ kind: "error", text: result.error });
      else if (result.pending) onNotice({ kind: "ok", text: "Instagram側の処理を待っています。数分以内に、自動で投稿されます。" });
      else onNotice({ kind: "ok", text: "投稿しました。" });
      router.refresh();
    } catch (e) {
      onNotice({ kind: "error", text: friendlyError(e, "投稿に失敗しました。") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-2xl border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start gap-3">
        {canApprove && (
          <input type="checkbox" checked={selected} onChange={onToggle} className="mt-1" aria-label="選択" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`rounded-full px-2.5 py-0.5 font-bold ${STATUS_CLASS[status]}`}>{IG_STATUS_LABELS[status]}</span>
            <span className="rounded-full border border-border px-2.5 py-0.5 font-semibold">{igVariantLabel(post.variant)}</span>
            {post.scheduledLabel && status !== "posted" && <span className="font-semibold text-accent-dark">投稿予定 {post.scheduledLabel}</span>}
            {post.postedLabel && <span className="text-foreground-muted">投稿 {post.postedLabel}</span>}
            {post.stale && <span className="font-semibold text-red-600">画像が最新ではありません</span>}
            {post.aiModel && <span className="text-foreground-muted">台本: {getModel(post.aiModel)?.name ?? post.aiModel}</span>}
          </div>
          <a href={post.articleUrl} target="_blank" rel="noreferrer" className="mt-1 block text-sm font-bold hover:text-accent-dark hover:underline">
            {post.title}
          </a>
        </div>
      </div>

      {post.errorMessage && (
        <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">
          {post.errorMessage}
          {post.attempts > 0 && `(試行 ${post.attempts}回)`}
        </p>
      )}

      {post.slideUrls.length > 0 && (
        <div className="mt-3 flex gap-2 overflow-x-auto pb-2">
          {post.slideUrls.map((url, i) => (
            <a key={url} href={url} target="_blank" rel="noreferrer" className="shrink-0">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={url} alt={`スライド${i + 1}`} loading="lazy" width={168} height={210} className="h-[210px] w-[168px] rounded-lg border border-border object-cover" />
            </a>
          ))}
        </div>
      )}

      {!editing && <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-foreground-muted">{post.caption}</p>}

      {editing && post.script && (
        <Editor
          post={post}
          onDone={() => {
            setEditing(false);
            router.refresh();
          }}
          onError={(text) => onNotice({ kind: "error", text })}
        />
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {canApprove && (
          <>
            <button type="button" disabled={busy || post.stale || !connected} onClick={approve} className={PRIMARY_BUTTON} title={connected ? "" : "先にInstagramを連携してください"}>
              承認して自動投稿に回す
            </button>
            <button type="button" disabled={busy || post.stale || !connected} onClick={publishNow} className={BUTTON}>
              今すぐ投稿
            </button>
          </>
        )}
        {status === "approved" && (
          <>
            <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="rounded-lg border border-border bg-surface px-2 py-1 text-base sm:text-xs" />
            <button type="button" disabled={busy || when === post.scheduledInput || when === ""} onClick={() => run(() => rescheduleInstagramAction({ id: post.id, scheduledAt: when }), "投稿予定を変更しました。")} className={BUTTON}>
              日時を変更
            </button>
            <button type="button" disabled={busy} onClick={publishNow} className={BUTTON}>
              今すぐ投稿
            </button>
            <button type="button" disabled={busy} onClick={() => run(() => unapproveInstagramAction(post.id))} className={BUTTON}>
              承認を取り消す
            </button>
          </>
        )}
        {status === "error" && (
          <button type="button" disabled={busy} onClick={() => run(() => retryInstagramAction(post.id), "再試行を予約しました。1時間以内に投稿されます。")} className={PRIMARY_BUTTON}>
            再試行
          </button>
        )}
        {status === "posted" && post.permalink && (
          <a href={post.permalink} target="_blank" rel="noreferrer" className={BUTTON}>
            Instagramで開く
          </a>
        )}
        {status === "posted" && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              window.confirm(
                "この投稿を下書きに戻します。\n投稿の記録(URL・投稿日時)は消え、もう一度、承認・投稿できる状態になります。\n\nInstagramにまだ残っている場合は、先にInstagram側で削除してください(そのまま再投稿すると、二重投稿になります)。\nよろしいですか?"
              ) && run(() => revertInstagramToDraftAction(post.id), "下書きに戻しました。")
            }
            className={BUTTON}
          >
            下書きに戻す
          </button>
        )}
        {canEdit && (
          <button type="button" disabled={busy} onClick={() => setEditing((v) => !v)} className={BUTTON}>
            {editing ? "編集を閉じる" : "文言を編集"}
          </button>
        )}
        {post.stale && post.script && status !== "posted" && status !== "publishing" && (
          <button type="button" disabled={busy} onClick={() => run(() => renderAllPages(post.id, (post.script?.slides.length ?? 0) + 2, setProgress), "画像を作り直しました。")} className={PRIMARY_BUTTON}>
            画像を作り直す
          </button>
        )}
        {(status === "draft" || status === "skipped" || status === "error") && (
          <select value={regenModel} onChange={(e) => setRegenModel(e.target.value)} disabled={busy} aria-label="作り直しに使うAIモデル" className="max-w-[12rem] rounded-full border border-border bg-surface px-2 py-1 text-base sm:text-xs">
            {MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        )}
        {(status === "draft" || status === "skipped" || status === "error") && (
          <button
            type="button"
            disabled={busy}
            onClick={() => window.confirm("台本をAIで作り直します(編集した内容は失われます)。よろしいですか?") && run(() => regenerateWithImages(post.id, regenModel, setProgress), "台本と画像を作り直しました。")}
            className={BUTTON}
          >
            台本から作り直す
          </button>
        )}
        {(status === "draft" || status === "approved" || status === "error") && (
          <button type="button" disabled={busy} onClick={() => run(() => skipInstagramAction(post.id))} className={BUTTON}>
            スキップ
          </button>
        )}
        {status !== "posted" && status !== "publishing" && (
          <button type="button" disabled={busy} onClick={() => window.confirm("この投稿を削除します。よろしいですか?") && run(() => deleteInstagramAction(post.id))} className={DANGER_BUTTON}>
            削除
          </button>
        )}
        {busy && <span className="text-xs text-foreground-muted">{progress || "処理中…"}</span>}
      </div>
    </li>
  );
}

// ─── 一覧 ───────────────────────────────────────────────────────────────

export function PostCards({ posts, connected, defaultModel }: { posts: InstagramPostRow[]; connected: boolean; defaultModel: string }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const approvable = posts.filter((p) => (p.status === "draft" || p.status === "skipped") && !p.stale);
  const chosen = approvable.filter((p) => selected.has(p.id));

  async function approveSelected() {
    if (chosen.length === 0) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await approveInstagramAction(chosen.map((p) => p.id));
      if (!result.ok) setNotice({ kind: "error", text: result.error });
      else {
        const rejected = result.rejected.map((r) => r.reason);
        setNotice({
          kind: rejected.length > 0 ? "error" : "ok",
          text: `${result.approved}件を承認しました。${rejected.length > 0 ? ` ${rejected.length}件は承認できませんでした: ${[...new Set(rejected)].join(" / ")}` : ""}`,
        });
        setSelected(new Set());
      }
      router.refresh();
    } catch (e) {
      setNotice({ kind: "error", text: friendlyError(e, "承認に失敗しました。") });
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="mt-3">
      {approvable.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <button type="button" className={BUTTON} onClick={() => setSelected(selected.size === approvable.length ? new Set() : new Set(approvable.map((p) => p.id)))}>
            {selected.size === approvable.length ? "選択を解除" : "すべて選択"}
          </button>
          <button type="button" disabled={busy || chosen.length === 0 || !connected} onClick={approveSelected} className={PRIMARY_BUTTON}>
            {busy ? "承認中…" : `選択した${chosen.length}件を承認して自動投稿に回す`}
          </button>
          {!connected && <span className="text-foreground-muted">先にInstagramを連携してください</span>}
        </div>
      )}
      {notice && (
        <p className={`mb-3 rounded-lg px-3 py-2 text-xs ${notice.kind === "ok" ? "bg-accent-soft text-accent-dark" : "bg-red-50 text-red-600"}`}>{notice.text}</p>
      )}
      {posts.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-border px-4 py-10 text-center text-sm text-foreground-muted">該当する投稿はありません。</p>
      ) : (
        <ul className="flex flex-col gap-4">
          {posts.map((post) => (
            <PostCard key={`${post.id}-${post.slideUrls[0] ?? ""}-${post.status}`} post={post} connected={connected} defaultModel={defaultModel} selected={selected.has(post.id)} onToggle={() => toggle(post.id)} onNotice={setNotice} />
          ))}
        </ul>
      )}
    </div>
  );
}

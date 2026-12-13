"use client";

import { useState } from "react";
import { proposalAction, saveOptimizeSettingsAction } from "./actions";

const BUTTON =
  "rounded-full border border-border px-3 py-1 text-[11px] font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY = "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";

export interface ProposalItem {
  id: string;
  title: string;
  /** 公開ページのパス(例: /slug/) */
  path: string;
  status: string;
  changesTitle: boolean;
  changesDescription: boolean;
  beforeTitle: string;
  afterTitle: string;
  beforeDescription: string;
  afterDescription: string;
  createdAt: string;
  appliedAt: string | null;
  evaluateAfter: string | null;
  opportunity: number | null;
  queries: string[];
  evaluation: string | null;
}

const MODES = [
  { value: "shadow", label: "シャドー", help: "案を記録するだけで、記事は変えません(最初の2週間の目安)。" },
  { value: "approval", label: "承認制", help: "案を承認待ちにします。下の「適用する」を押したものだけ変更します。" },
  { value: "auto", label: "自動", help: "上限の範囲で、案をそのまま変更します。28日後に評価して、悪化していれば自動で元に戻します。" },
] as const;

const STATUS_LABEL: Record<string, { label: string; className: string }> = {
  shadow: { label: "シャドー(未変更)", className: "bg-gray-100 text-gray-700" },
  pending: { label: "承認待ち", className: "bg-amber-100 text-amber-800" },
  applied: { label: "変更済み・評価待ち", className: "bg-blue-100 text-blue-800" },
  kept: { label: "評価済み(残した)", className: "bg-green-100 text-green-800" },
  reverted: { label: "元に戻した", className: "bg-red-100 text-red-700" },
  rejected: { label: "却下", className: "bg-gray-100 text-gray-500" },
  superseded: { label: "無効(記事が編集された)", className: "bg-gray-100 text-gray-500" },
};

type Result = { ok: true } | { ok: false; error: string };

export function OptimizePanel({ mode, weeklyCap, paused, proposals }: { mode: string; weeklyCap: number; paused: boolean; proposals: ProposalItem[] }) {
  const [selectedMode, setSelectedMode] = useState(mode);
  const [cap, setCap] = useState(weeklyCap);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function run(action: () => Promise<Result>, success: string) {
    setPending(true);
    setMessage(null);
    try {
      const result = await action();
      setMessage(result.ok ? { ok: true, text: success } : { ok: false, text: result.error });
    } catch {
      setMessage({ ok: false, text: "実行できませんでした。もう一度お試しください。" });
    } finally {
      setPending(false);
    }
  }

  const dirty = selectedMode !== mode || cap !== weeklyCap;

  return (
    <div>
      {paused && <p className="mb-2 text-xs font-semibold text-red-600">⏸ 一時停止中のため、自動の変更・評価は行いません(Discordの /resume で解除)。</p>}
      <fieldset className="flex flex-col gap-2" disabled={pending}>
        <legend className="sr-only">動作</legend>
        {MODES.map((m) => (
          <label key={m.value} className="flex items-start gap-2 text-xs">
            <input type="radio" name="optimize-mode" value={m.value} checked={selectedMode === m.value} onChange={() => setSelectedMode(m.value)} className="mt-0.5" />
            <span>
              <span className="font-semibold">{m.label}</span>
              <span className="ml-2 text-foreground-muted">{m.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-2">
          1週間(直近7日)の上限
          <select value={cap} onChange={(e) => setCap(Number(e.target.value))} disabled={pending} className="rounded border border-border bg-surface px-2 py-1">
            {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}件
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={PRIMARY} disabled={pending || !dirty} onClick={() => run(() => saveOptimizeSettingsAction({ mode: selectedMode, weeklyCap: cap }), "保存しました。")}>
          設定を保存
        </button>
        {message && (
          <span role="status" className={`font-semibold ${message.ok ? "text-green-700" : "text-red-600"}`}>
            {message.text}
          </span>
        )}
      </div>

      <div className="mt-4 overflow-x-auto rounded-2xl border border-border bg-surface">
        {proposals.length === 0 ? (
          <p className="p-4 text-xs text-foreground-muted">まだ案がありません。取り込みのあと、検索結果での表示のわりにクリックされていない記事から、案が作られます。</p>
        ) : (
          <table className="w-full min-w-[760px]">
            <thead>
              <tr>
                <th className="px-3 py-2 text-left text-[11px] font-semibold text-foreground-muted">記事 / 状態</th>
                <th className="px-3 py-2 text-left text-[11px] font-semibold text-foreground-muted">変更内容</th>
                <th className="px-3 py-2 text-left text-[11px] font-semibold text-foreground-muted">根拠・評価</th>
                <th className="px-3 py-2 text-right text-[11px] font-semibold text-foreground-muted">操作</th>
              </tr>
            </thead>
            <tbody>
              {proposals.map((p) => (
                <ProposalRow key={p.id} p={p} busy={pending} onAct={(action, confirmText, success) => {
                  if (confirmText && !window.confirm(confirmText)) return;
                  void run(() => proposalAction({ id: p.id, action }), success);
                }} />
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function ProposalRow({ p, busy, onAct }: { p: ProposalItem; busy: boolean; onAct: (action: "apply" | "reject" | "revert", confirmText: string | null, success: string) => void }) {
  const status = STATUS_LABEL[p.status] ?? { label: p.status, className: "bg-gray-100 text-gray-700" };
  const canApply = p.status === "pending" || p.status === "shadow";
  const canRevert = p.status === "applied" || p.status === "kept";
  return (
    <tr className="border-t border-border align-top text-xs">
      <td className="px-3 py-2">
        <a href={p.path} target="_blank" rel="noreferrer" className="font-semibold hover:text-accent-dark">
          {p.title}
        </a>
        <div className="mt-1">
          <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${status.className}`}>{status.label}</span>
        </div>
        <div className="mt-1 text-[10px] text-foreground-muted">
          作成 {p.createdAt}
          {p.appliedAt && ` / 変更 ${p.appliedAt}`}
          {p.status === "applied" && p.evaluateAfter && ` / 評価 ${p.evaluateAfter} 以降`}
        </div>
      </td>
      <td className="px-3 py-2">
        {p.changesTitle && (
          <div>
            <div className="text-[10px] font-semibold text-foreground-muted">タイトル</div>
            <div className="text-foreground-muted line-through">{p.beforeTitle}</div>
            <div className="font-semibold">{p.afterTitle}</div>
          </div>
        )}
        {p.changesDescription && (
          <div className={p.changesTitle ? "mt-2" : ""}>
            <div className="text-[10px] font-semibold text-foreground-muted">メタディスクリプション</div>
            {p.beforeDescription && <div className="text-foreground-muted line-through">{p.beforeDescription}</div>}
            <div>{p.afterDescription}</div>
          </div>
        )}
      </td>
      <td className="px-3 py-2 text-[11px] text-foreground-muted">
        {p.opportunity !== null && <div>見込み +{p.opportunity}クリック/28日</div>}
        {p.queries.length > 0 && <div>主なクエリ: {p.queries.join(" / ")}</div>}
        {p.evaluation && <div className="mt-1 font-semibold text-foreground">{p.evaluation}</div>}
      </td>
      <td className="px-3 py-2 text-right">
        <div className="flex flex-col items-end gap-1">
          {canApply && (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => onAct("apply", "この案で、記事のタイトル・メタディスクリプションを変更します。よろしいですか?", "適用しました。")}>
              適用する
            </button>
          )}
          {canApply && (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => onAct("reject", null, "却下しました。")}>
              却下
            </button>
          )}
          {canRevert && (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => onAct("revert", "変更前のタイトル・メタディスクリプションに戻します。よろしいですか?", "元に戻しました。")}>
              元に戻す
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { saveReelAutoSettingsAction } from "./actions";

export interface ReelAutoValues {
  auto: boolean;
  delayHours: number;
  shareToFeed: boolean;
  bgm: boolean;
}

/** リールの自動作成の設定。オンにすると、フィードの投稿のあと、その投稿の告知リールを自動で作って、指定の時間後に投稿する。 */
export function ReelAutoPanel({ initial, min, max }: { initial: ReelAutoValues; min: number; max: number }) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function save() {
    setSaving(true);
    setMessage(null);
    const result = await saveReelAutoSettingsAction(values);
    setSaving(false);
    if (result.ok) {
      setMessage({ kind: "ok", text: "保存しました。" });
      router.refresh();
    } else setMessage({ kind: "error", text: result.error });
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">自動作成の設定</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        オンにすると、フィード(カルーセル)を投稿したあと、その投稿の告知リールを自動で作り、自動で承認して、下の時間後に投稿します(確認なしで投稿されます)。
        見せ方は、9通りの中から自動で選ばれます。投稿できる時間帯は日本時間の8〜22時で、外れるときは、翌朝(8〜10時のどこか)になります。投稿の処理は毎時0分に行うため、実際の投稿は、次の0分の回です。
        オンにした時点で24時間以内に投稿したフィードから、対象になります(それより前の投稿は、対象外です)。
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={values.auto} onChange={(e) => setValues({ ...values, auto: e.target.checked })} />
          <span className="font-semibold">フィード投稿のあと、リールを自動で作って投稿する</span>
        </label>
        <label className="flex items-center gap-2">
          <span>フィード投稿の</span>
          <input
            type="number"
            min={min}
            max={max}
            value={values.delayHours}
            onChange={(e) => setValues({ ...values, delayHours: Number(e.target.value) })}
            className="w-16 rounded-lg border border-border bg-background px-2 py-1 text-right"
          />
          <span>時間後に投稿</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={values.shareToFeed} onChange={(e) => setValues({ ...values, shareToFeed: e.target.checked })} />
          <span>リールをフィードにも表示する</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={values.bgm} onChange={(e) => setValues({ ...values, bgm: e.target.checked })} />
          <span>BGMを付ける(音源がある間)</span>
        </label>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button type="button" disabled={saving} onClick={save} className="rounded-full bg-accent px-4 py-1.5 text-xs font-bold text-white hover:bg-accent-dark disabled:opacity-50">
          {saving ? "保存中…" : "設定を保存"}
        </button>
        {message && <p className={`text-xs ${message.kind === "ok" ? "text-green-700" : "text-red-600"}`}>{message.text}</p>}
      </div>
    </section>
  );
}

"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { saveReelAutoSettingsAction } from "./actions";

export interface ReelAutoValues {
  story: { auto: boolean; delayHours: number };
  reel: { auto: boolean; delayHours: number; shareToFeed: boolean };
  bgm: boolean;
}

const NUMBER_INPUT = "w-16 rounded-lg border border-border bg-background px-2 py-1 text-right";

/**
 * ストーリー・リールの自動作成の設定。オンにすると、フィードの投稿のあと、その投稿のストーリー(告知動画)・リール(内容をまとめた動画)を自動で作って、指定の時間後に投稿する。
 * ストーリーとリールは、別々に、オン・オフと投稿までの時間を決める。
 */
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
        オンにすると、フィード(カルーセル)を投稿したあと、その投稿の動画を自動で作り、自動で承認して、下の時間後に投稿します(確認なしで投稿されます)。
        ストーリーとリールは、別々に、オン・オフと時間を決められます。投稿できる時間帯は日本時間の8〜22時で、外れるときは、翌朝(8〜10時のどこか)になります。
        投稿の処理は毎時0分に行うため、実際の投稿は、次の0分の回です。オンにした時点で24時間以内に投稿したフィードから、対象になります(それより前の投稿は、対象外です)。
      </p>

      <div className="mt-3 space-y-3 text-sm">
        <div className="rounded-xl border border-border p-3">
          <p className="text-xs font-bold">ストーリー(告知動画・24時間で消える)</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-6 gap-y-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={values.story.auto} onChange={(e) => setValues({ ...values, story: { ...values.story, auto: e.target.checked } })} />
              <span className="font-semibold">フィード投稿のあと、ストーリーを自動で作って投稿する</span>
            </label>
            <label className="flex items-center gap-2">
              <span>フィード投稿の</span>
              <input type="number" min={min} max={max} value={values.story.delayHours} onChange={(e) => setValues({ ...values, story: { ...values.story, delayHours: Number(e.target.value) } })} className={NUMBER_INPUT} />
              <span>時間後に投稿</span>
            </label>
          </div>
        </div>

        <div className="rounded-xl border border-border p-3">
          <p className="text-xs font-bold">リール(投稿の内容を1枚にまとめた動画)</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-6 gap-y-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={values.reel.auto} onChange={(e) => setValues({ ...values, reel: { ...values.reel, auto: e.target.checked } })} />
              <span className="font-semibold">フィード投稿のあと、リールを自動で作って投稿する</span>
            </label>
            <label className="flex items-center gap-2">
              <span>フィード投稿の</span>
              <input type="number" min={min} max={max} value={values.reel.delayHours} onChange={(e) => setValues({ ...values, reel: { ...values.reel, delayHours: Number(e.target.value) } })} className={NUMBER_INPUT} />
              <span>時間後に投稿</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={values.reel.shareToFeed} onChange={(e) => setValues({ ...values, reel: { ...values.reel, shareToFeed: e.target.checked } })} />
              <span>リールをフィードにも表示する</span>
            </label>
          </div>
        </div>

        <label className="flex items-center gap-2">
          <input type="checkbox" checked={values.bgm} onChange={(e) => setValues({ ...values, bgm: e.target.checked })} />
          <span>動画にBGMを付ける(音源がある間。ストーリー・リールの両方)</span>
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

import {
  createInstagramScriptAction,
  finishInstagramRenderAction,
  regenerateInstagramScriptAction,
  renderInstagramPagesAction,
  saveInstagramEditAction,
} from "./actions";

// 台本づくり・画像づくりを、画面(ブラウザ)から、順に呼び出す。
// Netlifyの関数は約60秒で打ち切られる。AIの処理と、画像を描く処理は、本番ではそれぞれ数十秒かかるため、1回の呼び出しにまとめず、
//   ① 台本をAIで作る → ② 画像を数枚ずつ、並行して描く → ③ 仕上げ(すべて揃ったか確認して記録)
// の順に、別々の呼び出しで行う。

/** 1回の呼び出しで描く枚数 */
const PAGES_PER_CALL = 2;

export type StepResult<T = object> = ({ ok: true } & T) | { ok: false; error: string; retryable?: boolean };
export type Progress = (message: string) => void;

/** 時間切れや、画面が古いときなど、英語や技術的なメッセージのエラーを、わかりやすい説明にする。 */
export function friendlyError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  // デプロイのあとに、開いたままの古い画面から操作したとき(操作のIDが、新しいサーバーに無い)
  if (/Server Action .* was not found|failed-to-find-server-action/i.test(message)) {
    return "画面が古くなっています(サイトが更新されたため)。ページを再読み込みしてから、もう一度操作してください。";
  }
  if (/unexpected response|network error|failed to fetch|fetch failed|load failed/i.test(message)) {
    return "サーバーの応答が途中で切れました(処理に時間がかかりすぎた可能性があります)。画面を更新して、投稿の状態を確認してください。台本だけ作られている場合は、その投稿の「画像を作り直す」を押してください。";
  }
  return message || fallback;
}

/** 失敗(例外・エラーの応答)したら、1回だけやり直す。一時的な混雑や、起動直後の遅さを吸収するため。 */
async function withOneRetry<T extends { ok: boolean }>(task: () => Promise<T>): Promise<T | { ok: false; error: string }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await task();
      if (result.ok || attempt >= 1) return result;
    } catch (error) {
      if (attempt >= 1) return { ok: false, error: friendlyError(error, "処理に失敗しました。") };
    }
  }
}

/** 台本づくり(AI)を呼ぶ。AIの応答が時間切れ(retryable)だったときは、もう1回だけ、続けてやり直す。 */
async function scriptStep<T extends { ok: boolean; retryable?: boolean }>(task: () => Promise<T>, onProgress?: Progress): Promise<T> {
  const first = await task();
  if (first.ok || !first.retryable) return first;
  onProgress?.("AIの応答が遅れています。もう一度、台本を作っています…");
  return task();
}

/** 画像をすべて描いて、仕上げる。pageCount は、スライドの総枚数(表紙+本編+まとめ)。 */
export async function renderAllPages(postId: string, pageCount: number, onProgress?: Progress): Promise<StepResult> {
  const chunks: { from: number; count: number }[] = [];
  for (let from = 0; from < pageCount; from += PAGES_PER_CALL) chunks.push({ from, count: Math.min(PAGES_PER_CALL, pageCount - from) });

  let done = 0;
  onProgress?.(`画像を作成中…(0/${pageCount}枚)`);
  const results = await Promise.all(
    chunks.map(async (chunk) => {
      const result = await withOneRetry(() => renderInstagramPagesAction({ id: postId, ...chunk }));
      if (result.ok) {
        done += chunk.count;
        onProgress?.(`画像を作成中…(${done}/${pageCount}枚)`);
      }
      return result;
    })
  );
  const failed = results.find((r) => !r.ok);
  if (failed && !failed.ok) return failed;

  onProgress?.("画像を仕上げています…");
  return withOneRetry(() => finishInstagramRenderAction(postId));
}

/** 記事と切り口を指定して、台本→画像まで作る。画像づくりに失敗しても、台本は残る(id を返す)。 */
export async function createDraftWithImages(
  input: { articleId: string; variant: number; modelId?: string },
  onProgress?: Progress
): Promise<StepResult<{ id: string }> | { ok: false; error: string; id: string }> {
  onProgress?.("台本をAIで作成中…");
  let script;
  try {
    script = await scriptStep(() => createInstagramScriptAction(input), onProgress);
  } catch (error) {
    return { ok: false, error: friendlyError(error, "台本の作成に失敗しました。") };
  }
  if (!script.ok) return script;

  const rendered = await renderAllPages(script.id, script.pageCount, onProgress);
  if (!rendered.ok) {
    return { ok: false, id: script.id, error: `台本は保存しましたが、画像を作れませんでした(${rendered.error})。一覧の「画像を作り直す」で再試行できます。` };
  }
  return { ok: true, id: script.id };
}

/** 台本をAIで作り直して、画像も描き直す。 */
export async function regenerateWithImages(id: string, modelId: string | undefined, onProgress?: Progress): Promise<StepResult> {
  onProgress?.("台本をAIで作成中…");
  let script;
  try {
    script = await scriptStep(() => regenerateInstagramScriptAction(id, modelId), onProgress);
  } catch (error) {
    return { ok: false, error: friendlyError(error, "台本の作り直しに失敗しました。") };
  }
  if (!script.ok) return script;
  return renderAllPages(id, script.pageCount, onProgress);
}

/** 編集を保存して、画像も描き直す。 */
export async function saveEditWithImages(input: { id: string; script: unknown; caption: string }, onProgress?: Progress): Promise<StepResult> {
  onProgress?.("保存しています…");
  let saved;
  try {
    saved = await saveInstagramEditAction(input);
  } catch (error) {
    return { ok: false, error: friendlyError(error, "保存に失敗しました。") };
  }
  if (!saved.ok) return saved;
  return renderAllPages(input.id, saved.pageCount, onProgress);
}

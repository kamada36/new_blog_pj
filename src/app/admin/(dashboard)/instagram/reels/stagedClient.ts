import { friendlyError, type Progress, type StepResult } from "../stagedClient";
import { createReelAction, getReelSceneCountAction, renderReelPagesAction, startReelVideoAction } from "./actions";

// リールの動画づくりを、画面(ブラウザ)から、順に呼び出す。
// Netlifyの関数は約60秒で打ち切られるため、
//   ① リールを作る(記録だけ) → ② 部品の画像を数枚ずつ、並行して描く → ③ 動画の組み立てを依頼する(バックグラウンド関数が、数十秒〜数分で組み立てる)
// の順に、別々の呼び出しで行う。③のあとの完成は、画面が状態を読み直して知る。

/** 1回の呼び出しで描く部品の数 */
const SCENES_PER_CALL = 2;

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

/** 部品の画像をすべて描いて、動画の組み立てを始める。sceneCount は、シーンの総数(表紙+本編+まとめ)。 */
export async function buildReelVideo(reelId: string, sceneCount: number, onProgress?: Progress): Promise<StepResult> {
  const chunks: { from: number; count: number }[] = [];
  for (let from = 0; from < sceneCount; from += SCENES_PER_CALL) chunks.push({ from, count: Math.min(SCENES_PER_CALL, sceneCount - from) });

  let done = 0;
  onProgress?.(`部品の画像を作成中…(0/${sceneCount}個)`);
  const results = await Promise.all(
    chunks.map(async (chunk) => {
      const result = await withOneRetry(() => renderReelPagesAction({ id: reelId, ...chunk }));
      if (result.ok) {
        done += chunk.count;
        onProgress?.(`部品の画像を作成中…(${done}/${sceneCount}個)`);
      }
      return result;
    })
  );
  const failed = results.find((r) => !r.ok);
  if (failed && !failed.ok) return failed;

  onProgress?.("動画の組み立てを依頼しています…");
  return withOneRetry(() => startReelVideoAction(reelId));
}

/** 元の投稿からストーリー・リールを作り、続けて動画を作り始める。行の作成だけ成功して動画に失敗したときは、行は残る(id を返す)。 */
export async function createReelWithVideo(postId: string, kind: string, onProgress?: Progress): Promise<StepResult<{ id: string }> | { ok: false; error: string; id: string }> {
  onProgress?.("作成中…");
  let created;
  try {
    created = await createReelAction(postId, kind);
  } catch (error) {
    return { ok: false, error: friendlyError(error, "作成できませんでした。") };
  }
  if (!created.ok) return created;
  const built = await buildReelVideo(created.id, created.sceneCount, onProgress);
  if (!built.ok) return { ok: false, id: created.id, error: `作成しましたが、動画を作り始められませんでした(${built.error})。一覧の「動画を作り直す」で再試行できます。` };
  return { ok: true, id: created.id };
}

/** 既にあるリールの動画を、作り直す(部品の画像から)。 */
export async function rebuildReelVideo(reelId: string, onProgress?: Progress): Promise<StepResult> {
  let count;
  try {
    count = await getReelSceneCountAction(reelId);
  } catch (error) {
    return { ok: false, error: friendlyError(error, "リールの情報を読み取れませんでした。") };
  }
  if (!count.ok) return count;
  return buildReelVideo(reelId, count.sceneCount, onProgress);
}

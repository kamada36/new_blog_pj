// タイトル・メタの最適化で使う、純粋な計算(順位ごとの期待CTR・変更前後の比較)。DBには触らない。

/** 検索結果の順位ごとの、おおよその平均CTR。実績が無いときの「この順位なら、このくらいは取れるはず」という目安に使う。 */
const CTR_BY_POSITION: [number, number][] = [
  [1, 0.28],
  [2, 0.15],
  [3, 0.1],
  [4, 0.07],
  [5, 0.05],
  [6, 0.04],
  [7, 0.03],
  [8, 0.025],
  [9, 0.02],
  [10, 0.018],
  [20, 0.005],
];

/** 平均順位(1が最上位)から、期待されるCTR(0〜1)を返す。順位の間は直線で補う。20位より下は一定。 */
export function expectedCtr(position: number): number {
  if (!Number.isFinite(position) || position <= 1) return CTR_BY_POSITION[0][1];
  const last = CTR_BY_POSITION[CTR_BY_POSITION.length - 1];
  if (position >= last[0]) return 0.003;
  for (let i = 1; i < CTR_BY_POSITION.length; i++) {
    const [p1, c1] = CTR_BY_POSITION[i];
    const [p0, c0] = CTR_BY_POSITION[i - 1];
    if (position <= p1) return c0 + ((c1 - c0) * (position - p0)) / (p1 - p0);
  }
  return 0.003;
}

/** 2つの割合(clicks/impressions)の差の、z値(2標本の比率の検定)。正なら、2つ目のほうが高い。比べられないときは0。 */
export function twoProportionZ(a: { clicks: number; impressions: number }, b: { clicks: number; impressions: number }): number {
  if (a.impressions <= 0 || b.impressions <= 0) return 0;
  const p1 = a.clicks / a.impressions;
  const p2 = b.clicks / b.impressions;
  const pooled = (a.clicks + b.clicks) / (a.impressions + b.impressions);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.impressions + 1 / b.impressions));
  return se === 0 ? 0 : (p2 - p1) / se;
}

export interface WindowStats {
  /** 期間(日本時間の yyyy-MM-dd) */
  start: string;
  end: string;
  impressions: number;
  clicks: number;
  ctr: number;
  /** 表示回数で重みを付けた平均順位。表示が無ければ null */
  position: number | null;
  views: number;
}

export type Verdict = "improved" | "neutral" | "worse" | "inconclusive";

export interface Judgement {
  verdict: Verdict;
  reason: string;
  z: number;
  /** CTRの相対的な変化(+0.2 = 20%増)。変更前のCTRが0なら null */
  ctrChange: number | null;
  /** 平均順位の変化(正 = 順位が下がった) */
  positionChange: number | null;
}

/** 評価に必要な、変更前・変更後それぞれの最低表示回数 */
export const MIN_IMPRESSIONS_EACH = 150;
const Z_THRESHOLD = 1.645; // 片側5%
const WORSE_CTR_DROP = 0.2;
const IMPROVED_CTR_GAIN = 0.1;
/** これ以上順位が下がっていたら、CTRの低下を、タイトルのせいとは決めつけない */
const POSITION_DROP_EXCUSE = 1.5;

/**
 * 変更前と変更後の実績を比べて判定する。元に戻すのは「worse」だけなので、悪化とみなす条件を厳しくしてある:
 * CTRの低下が偶然とは言えず(z ≤ -1.645)、20%以上の低下で、順位が大きく下がったせいでもないとき。
 */
export function judge(before: WindowStats, after: WindowStats): Judgement {
  const positionChange = before.position !== null && after.position !== null ? Math.round((after.position - before.position) * 100) / 100 : null;
  const ctrChange = before.ctr > 0 ? (after.ctr - before.ctr) / before.ctr : null;
  const z = Math.round(twoProportionZ(before, after) * 100) / 100;
  const base = { z, ctrChange, positionChange };

  if (before.impressions < MIN_IMPRESSIONS_EACH || after.impressions < MIN_IMPRESSIONS_EACH) {
    return { ...base, verdict: "inconclusive", reason: `表示回数が少なく、判定できません(変更前${before.impressions}・変更後${after.impressions}。それぞれ${MIN_IMPRESSIONS_EACH}以上必要)。` };
  }
  if (z <= -Z_THRESHOLD && ctrChange !== null && ctrChange <= -WORSE_CTR_DROP) {
    if (positionChange !== null && positionChange > POSITION_DROP_EXCUSE) {
      return { ...base, verdict: "neutral", reason: `CTRは下がりましたが、平均順位が${positionChange.toFixed(1)}位下がっており、タイトルのせいとは言い切れないため、そのままにします。` };
    }
    return { ...base, verdict: "worse", reason: `CTRが${Math.round(Math.abs(ctrChange) * 100)}%低下しました(偶然とは言えない差)。順位は大きく変わっていないため、変更前の値へ戻します。` };
  }
  if (z >= Z_THRESHOLD && ctrChange !== null && ctrChange >= IMPROVED_CTR_GAIN) {
    return { ...base, verdict: "improved", reason: `CTRが${Math.round(ctrChange * 100)}%上がりました(偶然とは言えない差)。` };
  }
  if (before.clicks === 0 && after.clicks > 0 && z >= Z_THRESHOLD) {
    return { ...base, verdict: "improved", reason: "変更前はクリックが無く、変更後はクリックが出ています。" };
  }
  return { ...base, verdict: "neutral", reason: "はっきりした差は出ませんでした(そのまま残します)。" };
}

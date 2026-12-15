// 記事リンクの順番制。どの記事の、どの文面を、いつ使うかを決める。DBには依存しない純粋な計算(日付は日本時間の yyyy-MM-dd 文字列)。
//
// 規則:
//   - 順番は「まだ使っていない記事(新記事を先に、次に閲覧数の多い順)」→「最後に使った日が古い記事」。1件割り当てるたびに、順番が変わる。
//     回数の少ない順にしないのは、あとから公開した記事が、ほかの記事の回数に追いつくまで連続で選ばれてしまうため。
//   - 順番の来た記事に使える文面が無い(未作成・承認待ち)ときは、その記事を追い越して「使用済みの記事」を繰り返さず、枠を空ける。
//     まだ使っていない記事(初めて使うので、繰り返しにならない)は、追い越して割り当てる。
//   - 同じ記事は、同じ日に2回入れない。
//   - 同じ記事の中では、未使用の文面があればそれを(使った回数の少ない切り口から)、すべて使ったら、使った回数の少ない切り口を
//     もう一度使う。もう一度使うときは、元の投稿を書き換えず、新しい投稿(cycle を1つ増やした写し)を作る。
//     元の投稿が使用履歴として残り、CSVのサイトID(投稿ID)も別になるので、スプレッドシート側で登録済みと扱われない。
//   - 切り口の最新の投稿が「スキップ」なら、その切り口はもう使わない。全部の切り口がそうなら、記事を順番の対象から外す。

import { addDaysToDateKey } from "./schedule";

export interface RotationPost {
  id: string;
  variant: number;
  /** 同じ切り口の何回目の投稿か(1から) */
  cycle: number;
  status: string;
  scheduledDate: string | null;
  slot: number | null;
  scheduledTime: string | null;
}

export interface RotationArticle {
  id: string;
  title: string;
  /** 公開して間もない記事(まだ使っていない記事の中で、先に使う) */
  isNew: boolean;
  viewCount: number;
  posts: RotationPost[];
}

/** 承認されないまま投稿日を過ぎた割り当て。投稿されていないので、使用回数に数えない。 */
export function isExpiredReservation(post: { status: string; scheduledDate: string | null }, today: string): boolean {
  return post.scheduledDate !== null && post.scheduledDate < today && post.status !== "approved";
}

/**
 * 使用履歴になった投稿(承認済みで、投稿日が今日以前)。今日の分も、すでに投稿ツールへ渡した可能性があるので含める。
 * 回数が分からなくならないよう、承認の取り消し・スキップ・日付の変更・作り直しはできない。
 */
export function isUsedHistory(post: { status: string; scheduledDate: string | null }, today: string): boolean {
  return post.status === "approved" && post.scheduledDate !== null && post.scheduledDate <= today;
}

/** 使った順を比べるためのキー(日付 → 枠 → 時刻) */
function orderKey(date: string, slot: number | null, time: string): string {
  return `${date}#${String(slot ?? 0).padStart(2, "0")}#${time}`;
}

interface SimPost {
  /** 実際の投稿のID。写し(まだ無い投稿)は null */
  id: string | null;
  /** 写しを作るときの、元になる実際の投稿のID */
  sourceId: string;
  variant: number;
  cycle: number;
  status: string;
  date: string | null;
  key: string | null;
}

function toSimPosts(posts: RotationPost[], today: string): SimPost[] {
  return posts.map((p) => {
    const date = isExpiredReservation(p, today) ? null : p.scheduledDate;
    return {
      id: p.id,
      sourceId: p.id,
      variant: p.variant,
      cycle: p.cycle,
      status: p.status,
      date,
      key: date ? orderKey(date, p.slot, p.scheduledTime ?? "") : null,
    };
  });
}

/** この記事を最後に使う時点(予定を含む)。一度も使っていなければ null。 */
function lastKeyOf(posts: SimPost[]): string | null {
  let last: string | null = null;
  for (const p of posts) if (p.key && (last === null || p.key > last)) last = p.key;
  return last;
}

export type WaitingReason = "noText" | "needsApproval";

type Supply =
  | { kind: "fresh"; post: SimPost }
  | { kind: "reuse"; source: SimPost; cycle: number }
  | { kind: "waiting"; reason: WaitingReason }
  | { kind: "excluded" };

/**
 * この記事が次に使える文面。
 * reserveDrafts が true なら、承認前(承認待ち)の文面にも、日付だけを予約する(承認待ちのまま。承認されないまま投稿日を過ぎたら、予約は解除される)。
 */
function nextSupply(posts: SimPost[], reserveDrafts = false): Supply {
  if (posts.length === 0) return { kind: "waiting", reason: "noText" };

  const variants = new Map<number, { latest: SimPost; uses: number; lastKey: string }>();
  for (const p of posts) {
    const v = variants.get(p.variant) ?? { latest: p, uses: 0, lastKey: "" };
    if (p.cycle > v.latest.cycle) v.latest = p;
    if (p.key) {
      v.uses++;
      if (p.key > v.lastKey) v.lastKey = p.key;
    }
    variants.set(p.variant, v);
  }
  const live = [...variants].filter(([, v]) => v.latest.status !== "skipped");
  if (live.length === 0) return { kind: "excluded" };

  const liveNumbers = new Set(live.map(([variant]) => variant));
  const unused = posts.filter((p) => liveNumbers.has(p.variant) && p.date === null && p.status !== "skipped");
  const usesOf = (variant: number) => variants.get(variant)!.uses;
  const fresh = unused
    .filter((p) => p.status === "approved")
    .sort((a, b) => usesOf(a.variant) - usesOf(b.variant) || a.variant - b.variant || a.cycle - b.cycle)[0];
  if (fresh) return { kind: "fresh", post: fresh };
  if (reserveDrafts) {
    const draft = unused
      .filter((p) => p.status === "draft")
      .sort((a, b) => usesOf(a.variant) - usesOf(b.variant) || a.variant - b.variant || a.cycle - b.cycle)[0];
    if (draft) return { kind: "fresh", post: draft };
  }
  if (unused.length > 0) return { kind: "waiting", reason: "needsApproval" };

  const [, chosen] = live.sort(([a, x], [b, y]) => x.uses - y.uses || x.lastKey.localeCompare(y.lastKey) || a - b)[0];
  return { kind: "reuse", source: chosen.latest, cycle: chosen.latest.cycle + 1 };
}

interface SimArticle {
  article: RotationArticle;
  posts: SimPost[];
  lastKey: string | null;
}

function compareQueue(a: SimArticle, b: SimArticle): number {
  if (a.lastKey === null || b.lastKey === null) {
    if (a.lastKey !== null) return 1;
    if (b.lastKey !== null) return -1;
    return (
      Number(b.article.isNew) - Number(a.article.isNew) ||
      b.article.viewCount - a.article.viewCount ||
      a.article.id.localeCompare(b.article.id)
    );
  }
  return a.lastKey.localeCompare(b.lastKey) || a.article.id.localeCompare(b.article.id);
}

function toSimArticles(articles: RotationArticle[], today: string): SimArticle[] {
  return articles.map((article) => {
    const posts = toSimPosts(article.posts, today);
    return { article, posts, lastKey: lastKeyOf(posts) };
  });
}

export type RotationAssignment = { articleId: string; date: string; slot: number } & (
  | { kind: "fresh"; postId: string }
  | { kind: "reuse"; sourcePostId: string; variant: number; cycle: number }
);

export interface WaitingArticle {
  articleId: string;
  title: string;
  reason: WaitingReason;
}

export interface RotationPlan {
  assignments: RotationAssignment[];
  /** 割り当てられずに空いた枠の数 */
  emptySlots: number;
  /** 枠が空く原因になった、作成・承認を待っている記事(順番の早い順) */
  waiting: WaitingArticle[];
}

/**
 * 日付を順に、各日の「投稿位置」を前から埋める。位置 i(0始まり)の時間枠は (i % 枠の数) + 1。
 * 例: 1日3投稿・3枠なら 1,2,3 / 1日5投稿・3枠なら 1,2,3,1,2(同じ枠に2件入る日がある)。
 */
export function planRotation(params: {
  /** 公開中の記事 */
  articles: RotationArticle[];
  /** すでに埋まっている日付・枠(1件につき1要素) */
  occupied: { date: string; slot: number }[];
  today: string;
  startDate: string;
  days: number;
  postsPerDay: number;
  slotCount: number;
  /** 承認前の文面にも、日付を予約する(週次の自動作成用) */
  reserveDrafts?: boolean;
}): RotationPlan {
  const { articles, occupied, today, startDate, days, postsPerDay, slotCount, reserveDrafts = false } = params;

  const capacityBySlot = new Map<number, number>();
  for (let i = 0; i < postsPerDay; i++) {
    const slot = (i % slotCount) + 1;
    capacityBySlot.set(slot, (capacityBySlot.get(slot) ?? 0) + 1);
  }
  const filled = new Map<string, number>(); // `${date}#${slot}` → 件数
  for (const o of occupied) filled.set(`${o.date}#${o.slot}`, (filled.get(`${o.date}#${o.slot}`) ?? 0) + 1);

  const sims = toSimArticles(articles, today);
  const assignments: RotationAssignment[] = [];
  const waiting = new Map<string, WaitingArticle>();
  let emptySlots = 0;
  let sequence = 0;

  function pick(date: string): { sim: SimArticle; supply: Extract<Supply, { kind: "fresh" | "reuse" }> } | { blockers: WaitingArticle[] } {
    const blockers: WaitingArticle[] = [];
    for (const sim of [...sims].sort(compareQueue)) {
      const supply = nextSupply(sim.posts, reserveDrafts);
      if (supply.kind === "excluded") continue;
      if (supply.kind === "waiting") {
        blockers.push({ articleId: sim.article.id, title: sim.article.title, reason: supply.reason });
        continue;
      }
      if (sim.posts.some((p) => p.date === date)) continue;
      // 順番が先の記事が待っているあいだは、使用済みの記事を繰り返さない
      if (blockers.length > 0 && sim.lastKey !== null) continue;
      return { sim, supply };
    }
    return { blockers };
  }

  for (let offset = 0; offset < days; offset++) {
    const date = addDaysToDateKey(startDate, offset);
    for (const [slot, capacity] of capacityBySlot) {
      for (let n = filled.get(`${date}#${slot}`) ?? 0; n < capacity; n++) {
        const picked = pick(date);
        if ("blockers" in picked) {
          emptySlots++;
          for (const blocker of picked.blockers) waiting.set(blocker.articleId, blocker);
          continue;
        }
        const { sim, supply } = picked;
        const key = orderKey(date, slot, `~${String(sequence++).padStart(6, "0")}`);
        if (supply.kind === "fresh") {
          supply.post.date = date;
          supply.post.key = key;
          assignments.push({ articleId: sim.article.id, date, slot, kind: "fresh", postId: supply.post.id! });
        } else {
          const { source, cycle } = supply;
          sim.posts.push({ id: null, sourceId: source.sourceId, variant: source.variant, cycle, status: "draft", date, key });
          assignments.push({
            articleId: sim.article.id,
            date,
            slot,
            kind: "reuse",
            sourcePostId: source.sourceId,
            variant: source.variant,
            cycle,
          });
        }
        sim.lastKey = key;
      }
    }
  }

  return { assignments, emptySlots, waiting: [...waiting.values()] };
}

export interface ArticleUsage {
  articleId: string;
  title: string;
  /** 投稿日が今日以前の回数 */
  used: number;
  /** 明日以降の予定の数 */
  upcoming: number;
  lastUsedDate: string | null;
  nextDate: string | null;
  /** 次に使える状態か。waiting は作成・承認待ち、excluded はすべてスキップ */
  state: "ready" | WaitingReason | "excluded";
}

/** 記事ごとの使用状況を、次に使う順に並べる(順番の対象外の記事は最後)。 */
export function summarizeRotation(articles: RotationArticle[], today: string): ArticleUsage[] {
  return toSimArticles(articles, today)
    .sort(compareQueue)
    .map(({ article, posts }) => {
      const dates = posts.flatMap((p) => (p.date ? [p.date] : [])).sort();
      const past = dates.filter((d) => d <= today);
      const future = dates.filter((d) => d > today);
      const supply = nextSupply(posts);
      return {
        articleId: article.id,
        title: article.title,
        used: past.length,
        upcoming: future.length,
        lastUsedDate: past.at(-1) ?? null,
        nextDate: future[0] ?? null,
        state: supply.kind === "waiting" ? supply.reason : supply.kind === "excluded" ? ("excluded" as const) : ("ready" as const),
      };
    })
    .sort((a, b) => Number(a.state === "excluded") - Number(b.state === "excluded"));
}

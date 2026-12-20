/**
 * Instagramのリール(縦型の動画)の、作成 → シーン画像 → 動画の組み立て(ffmpeg) → 承認 → 投稿 の動作確認。
 * Instagram APIの本物は呼ばず、fetch を差し替えた偽の応答で動かす(コンテナ作成・処理待ち・公開)。
 * シーン画像・動画は、R2へ実際に書き込む(確認のあと、書いたものは消す)。フォントとキャラクター画像も、実際に取得する。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。
 *
 *   npx prisma dev --name reeltest --detach
 *   DIRECT_URL=<URL> DATABASE_URL=<URL> npx prisma migrate deploy      # ← DIRECT_URL も必ず指定する(未指定だと、本番へ向く)
 *   DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-instagram-reel.ts
 *   REEL_BUNDLE=1 を付けると、Netlifyにデプロイされる形(esbuildでまとめた netlify/functions/instagram-reel-background.mjs。先に npm run build:functions)の関数で、動画の組み立て・投稿を動かす。
 */
import "dotenv/config";
import assert from "node:assert/strict";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

process.env.AUTH_SECRET = "test-secret";
process.env.URL = "https://site.test";

const realFetch = globalThis.fetch;
const igCalls: { method: string; path: string; body: Record<string, string> }[] = [];
const backgroundRuns: Promise<void>[] = [];
let containerPolls = 0;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { scriptSchema } = await import("../src/lib/instagram/script");
  const { createReel, renderReelPages, startVideoBuild, approveReels, saveReelCaption, deleteReel, expireStaleBuilds } = await import("../src/lib/instagram/reel/store");
  const { executeVideoBuild } = await import("../src/lib/instagram/reel/build");
  const { publishReel } = await import("../src/lib/instagram/reel/publish");
  const { publishDuePosts } = await import("../src/lib/instagram/publish");
  const { loadReelTarget } = await import("../src/lib/instagram/reel/target");
  const { REEL_SECONDS } = await import("../src/lib/instagram/reel/timeline");
  const { lookFor } = await import("../src/lib/instagram/reel/patterns");
  const { buildReelCaption } = await import("../src/lib/instagram/reel/format");
  const bundled = Boolean(process.env.REEL_BUNDLE);
  const reelBackground = (await import(bundled ? "../netlify/functions/instagram-reel-background.mjs" : "../netlify/functions-src/instagram-reel-background")).default as (req: Request) => Promise<void>;
  const { reelToken } = await import("../src/lib/instagram/reel/dispatch");
  const { deleteFileFromR2 } = await import("../src/lib/r2");

  // 偽のInstagram API・偽のバックグラウンド関数の呼び出し(関数の本体を、この場で動かす)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host === "graph.facebook.com") {
      const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      const path = url.pathname.replace(/^\/v[\d.]+\//, "");
      igCalls.push({ method: init?.method ?? "GET", path, body });
      if (path.endsWith("/media") && init?.method === "POST") return json({ id: "container-1" });
      if (path === "container-1") return json({ status_code: ++containerPolls >= 2 ? "FINISHED" : "IN_PROGRESS", status: "ok" });
      if (path.endsWith("/media_publish")) return json({ id: "media-1" });
      if (path === "media-1") return json({ permalink: "https://www.instagram.com/reel/TEST/" });
      return json({ error: { message: `想定外の呼び出し: ${path}` } }, 400);
    }
    if (url.host === "site.test" && url.pathname === "/.netlify/functions/instagram-reel-background") {
      const req = new Request(url, { method: "POST", headers: init?.headers as HeadersInit, body: init?.body as BodyInit });
      backgroundRuns.push(reelBackground(req));
      return new Response(null, { status: 202 });
    }
    return realFetch(input, init);
  }) as typeof fetch;

  // ── 準備(使い捨てDB) ──
  await prisma.instagramReel.deleteMany();
  await prisma.instagramPost.deleteMany();
  await prisma.instagramSetting.deleteMany();
  await prisma.article.deleteMany();
  const user = await prisma.user.upsert({ where: { email: "reel-test@example.com" }, update: {}, create: { email: "reel-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "reel-test" }, update: {}, create: { name: "テスト", slug: "reel-test" } });
  const article = await prisma.article.create({
    data: { title: "リールのテスト記事", slug: "reel-test-1", contentMarkdown: "## 見出し\n本文です。", excerpt: "", status: "published", publishedAt: new Date(), categoryId: category.id, authorId: user.id },
  });
  const script = scriptSchema.parse({
    hook: { kicker: "製造業からIT転職へ", title: "製造業の経験は、IT転職で武器になる", highlight: "武器", sub: "未経験でも評価される3つの強み", resilientEmotion: "wink", aikoEmotion: "surprised" },
    slides: [
      { type: "point", heading: "品質管理の目は強み", bullets: ["不具合を見つける習慣", "再発防止まで考える力", "手順を守る正確さ"], aiko: { emotion: "worried", line: "ITの経験ゼロでも通用する?" }, resilient: { emotion: "happy", line: "テストや品質保証で、そのまま活きますよ。" } },
      { type: "point", heading: "改善の発想も使える", bullets: ["ムダを見つけて減らす", "小さく試して直していく"], aiko: { emotion: "surprised", line: "カイゼンってITでも使うの?" }, resilient: { emotion: "wink", line: "開発の進め方と相性がいいんです。" } },
      { type: "point", heading: "まず強みを書き出す", bullets: ["これまでの仕事を棚卸し", "ITの言葉に言い換える"], aiko: { emotion: "blank", line: "何から手をつければいいのかな…" }, resilient: { emotion: "normal", line: "まず紙に、仕事を10個書き出しましょう。" } },
    ],
    cta: { recap: ["現場の目は、品質保証で活きる", "強みは、ITの言葉に言い換える"], line: "保存して、応募前に見返してくださいね" },
    caption: "サンプルのキャプションです。",
    hashtags: ["#未経験転職", "#IT転職"],
  });
  const post = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 1, script, caption: "投稿のキャプション\n\n#未経験転職", status: "posted", postedAt: new Date() } });
  const draftPost = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 3, script, caption: "未投稿" } });
  const keys: string[] = [];

  try {
    // ── 作成(1つの投稿に1本まで) ──
    const created = await createReel(post.id);
    assert.equal(created.sceneCount, lookFor(created.id).pattern.parts.length);
    await assert.rejects(() => createReel(post.id), /すでに/);
    await assert.rejects(() => createReel(draftPost.id), /投稿し終えた/);
    const reel0 = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(reel0.caption, buildReelCaption("リールのテスト記事", ["#未経験転職", "#IT転職"]), "キャプションは、告知用の文面になる");
    assert.match(reel0.caption, /フィードの投稿をチェック/);
    assert.equal(reel0.videoStatus, "none");

    // ── 部品の画像(2個ずつ・並行。本番の画面と同じ分け方) ──
    const target0 = await loadReelTarget(created.id);
    const t0 = Date.now();
    await Promise.all(Array.from({ length: Math.ceil(created.sceneCount / 2) }, (_, i) => i * 2).map((from) => renderReelPages(created.id, from, Math.min(2, created.sceneCount - from))));
    console.log(`部品の画像 ${created.sceneCount} 個を描きました(${Date.now() - t0}ms)`);
    await assert.rejects(() => renderReelPages(created.id, 99, 1), /指定が正しくありません/);

    // ── 動画の組み立て ──
    await startVideoBuild(created.id);
    const building = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(building.videoStatus, "building");
    assert.equal((building.sceneKeys as string[]).length, created.sceneCount);
    keys.push(...(building.sceneKeys as string[]));
    const t1 = Date.now();
    if (bundled) {
      await reelBackground(new Request("https://site.test/.netlify/functions/instagram-reel-background", { method: "POST", headers: { "x-reel-token": reelToken("build", created.id) }, body: JSON.stringify({ reelId: created.id, task: "build" }) }));
    } else await executeVideoBuild(created.id);
    const built = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(built.videoStatus, "ready", `動画の状態: ${built.videoStatus} ${built.videoError ?? ""}`);
    assert.equal(built.videoHash, target0.hash);
    assert.ok(built.videoKey && built.videoUrl && built.coverUrl);
    keys.push(built.videoKey!);
    assert.equal(built.durationSec, REEL_SECONDS);
    console.log(`動画を組み立てました(${Date.now() - t1}ms, ${built.durationSec}秒)`);
    const head = await realFetch(built.videoUrl!, { method: "GET" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "video/mp4");
    const bytes = new Uint8Array(await head.arrayBuffer());
    assert.ok(bytes.length > 50_000, `動画のサイズ: ${bytes.length}`);
    assert.equal(Buffer.from(bytes.slice(4, 8)).toString(), "ftyp", "MP4の先頭");

    // 「作成中」のまま止まったものは、失敗として記録される
    await prisma.instagramReel.update({ where: { id: created.id }, data: { videoStatus: "building", videoStartedAt: new Date(Date.now() - 60 * 60 * 1000) } });
    await expireStaleBuilds(17 * 60 * 1000);
    assert.equal((await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } })).videoStatus, "error");
    await prisma.instagramReel.update({ where: { id: created.id }, data: { videoStatus: "ready", videoError: null } });

    // ── 承認: 未連携なら断る / 連携後は、日が割り当てられる ──
    const notConnected = await approveReels([created.id]);
    assert.equal(notConnected.approved, 0);
    assert.match(notConnected.rejected[0].reason, /未連携/);
    await prisma.instagramSetting.upsert({ where: { id: "default" }, update: { igUserId: "ig-user-1", igUsername: "tester", accessToken: "token-1", weekdays: "0,1,2,3,4,5,6" }, create: { id: "default", igUserId: "ig-user-1", igUsername: "tester", accessToken: "token-1", weekdays: "0,1,2,3,4,5,6" } });

    // 台本が変わって動画が古い → 承認できない
    await prisma.instagramPost.update({ where: { id: post.id }, data: { script: { ...script, hook: { ...script.hook, sub: "変えた小見出し" } } } });
    const stale = await approveReels([created.id]);
    assert.equal(stale.approved, 0);
    assert.match(stale.rejected[0].reason, /最新ではありません/);
    await prisma.instagramPost.update({ where: { id: post.id }, data: { script } });

    // キャプションの編集 → 承認待ちのまま。長すぎると断る
    await saveReelCaption(created.id, "リール用に直したキャプション\n\n#IT転職");
    await assert.rejects(() => saveReelCaption(created.id, "あ".repeat(2300)), /2200文字以内/);
    const approved = await approveReels([created.id]);
    assert.equal(approved.approved, 1, JSON.stringify(approved));
    const afterApprove = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(afterApprove.status, "approved");
    assert.ok(afterApprove.scheduledAt && afterApprove.scheduledAt.getTime() > Date.now());

    // 承認済みのカルーセルと同じ日には、入らない(1日1投稿の枠は、カルーセルとリールで共有)
    const second = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 2, script, caption: "2本目" } });
    const { approvePosts } = await import("../src/lib/instagram/store");
    await prisma.instagramPost.update({ where: { id: second.id }, data: { slideUrls: ["https://x/1.jpg", "https://x/2.jpg"] } });
    void approvePosts; // 画像が最新ではないため、ここでは承認しない(枠の共有は、takenTimes がリールを数えることで確認する)
    const { takenTimes } = await import("../src/lib/instagram/store");
    const taken = await takenTimes([]);
    assert.ok(taken.some((t) => t.getTime() === afterApprove.scheduledAt!.getTime()), "リールの予定日時が、埋まった日時に数えられる");
    await prisma.instagramPost.delete({ where: { id: second.id } });

    // ── 定期実行 → バックグラウンド関数 → 投稿 ──
    await prisma.instagramReel.update({ where: { id: created.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });
    const due = await publishDuePosts(24_000);
    assert.equal(due.kind, "pending", "定期実行は、リールの投稿を依頼して、すぐに戻る");
    assert.equal(backgroundRuns.length, 1);
    // 不正なトークンの呼び出しは、何もしない
    await reelBackground(new Request("https://site.test/.netlify/functions/instagram-reel-background", { method: "POST", headers: { "x-reel-token": "bad" }, body: JSON.stringify({ reelId: created.id, task: "publish" }) }));
    assert.equal(igCalls.length, 0, "不正な呼び出しでは、Instagramを呼ばない");
    const t2 = Date.now();
    await Promise.all(backgroundRuns);
    console.log(`投稿の処理が終わりました(${Date.now() - t2}ms)`);
    const posted = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(posted.status, "posted", `状態: ${posted.status} ${posted.errorMessage ?? ""}`);
    assert.equal(posted.mediaId, "media-1");
    assert.equal(posted.permalink, "https://www.instagram.com/reel/TEST/");
    assert.ok(posted.postedAt);

    const create = igCalls.find((c) => c.method === "POST" && c.path === "ig-user-1/media");
    assert.ok(create);
    assert.equal(create!.body.media_type, "REELS");
    assert.equal(create!.body.video_url, built.videoUrl);
    assert.equal(create!.body.cover_url, built.coverUrl);
    assert.equal(create!.body.share_to_feed, "true");
    assert.equal(create!.body.caption, "リール用に直したキャプション\n\n#IT転職");
    assert.equal(create!.body.access_token, "token-1");
    assert.ok(igCalls.some((c) => c.path === "ig-user-1/media_publish" && c.body.creation_id === "container-1"));
    console.log("Instagram APIの呼び出し:", igCalls.map((c) => `${c.method} ${c.path}`).join(" / "));

    // 投稿済みは、もう一度投稿されない(確保できない)
    assert.equal((await publishReel(created.id, 10_000)).kind, "none");
    // 投稿済みは、削除できない
    assert.equal(await deleteReel(created.id), false);

    // ── 動画が古いときは、投稿しない(承認後に台本が変わった場合) ──
    await prisma.instagramReel.update({ where: { id: created.id }, data: { status: "approved", scheduledAt: new Date(), creationId: null, mediaId: null } });
    await prisma.instagramPost.update({ where: { id: post.id }, data: { script: { ...script, hook: { ...script.hook, title: "別の見出しに変えた" } } } });
    igCalls.length = 0;
    const blocked = await publishReel(created.id, 10_000);
    assert.equal(blocked.kind, "error");
    assert.ok(blocked.kind === "error" && /最新ではありません/.test(blocked.message));
    assert.equal(igCalls.length, 0, "古い動画は、Instagramへ送らない");

    // ── 後片付け: 投稿済み以外は、動画・部品の画像ごと削除できる ──
    await prisma.instagramReel.update({ where: { id: created.id }, data: { status: "draft" } });
    assert.equal(await deleteReel(created.id), true);
    assert.equal(await prisma.instagramReel.count(), 0);
    assert.equal(await prisma.instagramPost.count(), 2, "元の投稿は残る");
    console.log("すべて成功しました。");
  } finally {
    await Promise.allSettled(keys.map((k) => deleteFileFromR2(k)));
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

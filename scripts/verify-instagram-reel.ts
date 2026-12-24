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

// BGMの音源の置き場は、確認用の別のフォルダにする(本番の音源に触れない・本番の音源が、確認用の動画に入らないように)
const bgmTestPrefix = `instagram/bgm-test-${Date.now()}`;
process.env.INSTAGRAM_BGM_PREFIX = bgmTestPrefix;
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
  const { pickAutoReelTime } = await import("../src/lib/instagram/reel/autoSchedule");
  const { runReelAutoTick } = await import("../src/lib/instagram/reel/auto");
  const { reelAutoToken, REEL_AUTO_TOKEN_ID } = await import("../src/lib/instagram/reel/autoTrigger");
  const { verifyJobToken } = await import("../src/lib/ai/jobs/token");
  const { takenReelTimes } = await import("../src/lib/instagram/store");
  const bundled = Boolean(process.env.REEL_BUNDLE);
  const { findFfmpeg } = await import("../src/lib/instagram/reel/video");
  const { spawn } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const runFfmpeg = (args: string[]) =>
    new Promise<string>((resolveRun, rejectRun) => {
      const child = spawn(findFfmpeg(), args, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      child.on("close", (code) => (code === 0 ? resolveRun(stderr) : rejectRun(new Error(stderr.slice(-300)))));
    });
  /** 動画の音声の平均音量(dB)。音声が無ければ -Infinity。キャッシュを避けるため、URLに時刻を付けて取る */
  const download = async (url: string) => {
    const res = await realFetch(`${url}?t=${Date.now()}-${Math.random()}`);
    assert.equal(res.status, 200);
    const file = join(await mkdtemp(join(tmpdir(), "reel-check-")), "v.mp4");
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    return file;
  };
  const meanVolume = async (url: string): Promise<number> => {
    const stderr = await runFfmpeg(["-hide_banner", "-i", await download(url), "-af", "volumedetect", "-vn", "-f", "null", "-"]);
    const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
    return m ? Number(m[1]) : Number.NEGATIVE_INFINITY;
  };
  /** 音声・映像それぞれの長さ(秒) */
  const videoSpans = async (url: string) => {
    const file = await download(url);
    const seconds = async (stream: "a" | "v") => {
      const stderr = await runFfmpeg(["-hide_banner", "-i", file, "-map", `0:${stream}`, "-c", "copy", "-f", "null", "-"]);
      const t = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
      return t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : 0;
    };
    return { audio: await seconds("a"), video: await seconds("v") };
  };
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
    // ══ ストーリー(告知動画): 作成 → 部品 → 動画 → 承認 → 投稿(STORIES) ══
    // ── 作成(1つの投稿に、種別ごとに1本まで) ──
    const created = await createReel(post.id, { kind: "story" });
    assert.equal(created.sceneCount, lookFor(created.id).pattern.parts.length);
    await assert.rejects(() => createReel(post.id, { kind: "story" }), /すでに/);
    await assert.rejects(() => createReel(draftPost.id, { kind: "story" }), /投稿し終えた/);
    assert.equal((await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } })).kind, "story");
    const reel0 = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(reel0.caption, buildReelCaption("リールのテスト記事", ["#未経験転職", "#IT転職"]), "ストーリーのキャプションは、告知用の文面(投稿には使わない)");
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
    assert.equal(built.bgmName, null, "音源が無ければ、BGMなし(無音)");
    assert.ok((await meanVolume(built.videoUrl!)) < -80, "音源が無いときは、無音");

    // ── BGM(音源は、確認用のフォルダに置く) ──
    {
      const { bgmNameOf, isBgmKey, pickBgm, pickStartSec, listBgmTracks } = await import("../src/lib/instagram/reel/bgm");
      const { putObjectToR2 } = await import("../src/lib/r2");
      assert.equal(bgmNameOf(`${bgmTestPrefix}/ふわふわ.mp3`), "ふわふわ");
      assert.ok(isBgmKey(`${bgmTestPrefix}/a.MP3`) && isBgmKey(`${bgmTestPrefix}/b.wav`));
      assert.ok(!isBgmKey(`${bgmTestPrefix}/memo.txt`) && !isBgmKey("other/a.mp3") && !isBgmKey(`${bgmTestPrefix}/`), "音源でないもの・別のフォルダは対象外");
      assert.equal(pickBgm([], null), null);
      assert.equal(pickBgm([{ name: "a" }], "a")?.name, "a", "1曲だけなら、直前と同じでも使う");
      assert.equal(pickBgm([{ name: "a" }, { name: "b" }], "a", () => 0)?.name, "b", "直前の曲は避ける");
      assert.equal(pickBgm([{ name: "a" }, { name: "b" }], "b", () => 0.99)?.name, "a");
      assert.equal(pickStartSec(5), 0, "短い曲は、頭から");
      assert.equal(pickStartSec(60, () => 0), 0);
      assert.ok(pickStartSec(60, () => 0.999999) <= 60 - REEL_SECONDS - 0.5 + 0.05, "最後に、動画の長さぶんが残る");

      // 確認用の音源を作って、R2に置く(wav と、mp3(ffmpegが対応していれば))
      const dir = await mkdtemp(join(tmpdir(), "bgm-test-"));
      const make = async (name: string, hz: number, codecArgs: string[] = []) => {
        const out = join(dir, name);
        await runFfmpeg(["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=${hz}:duration=20`, "-ac", "2", ...codecArgs, out]);
        const key = `${bgmTestPrefix}/${name}`;
        await putObjectToR2(key, await readFile(out), name.endsWith(".mp3") ? "audio/mpeg" : "audio/wav");
        keys.push(key);
      };
      await make("test-a.wav", 440);
      await make("test-b.mp3", 660, ["-codec:a", "libmp3lame"]).catch(() => console.log("(この ffmpeg は mp3 の書き出しに対応していないため、mp3 の音源の確認は飛ばします)"));
      const memoKey = `${bgmTestPrefix}/memo.txt`;
      await putObjectToR2(memoKey, Buffer.from("メモ"), "text/plain");
      keys.push(memoKey);
      const tracks = await listBgmTracks();
      assert.ok(tracks.length >= 1 && tracks.every((t) => /^test-[ab]$/.test(t.name)), `音源の一覧(メモは含まない): ${tracks.map((t) => t.name)}`);

      const rebuild = async () => {
        await prisma.instagramReel.update({ where: { id: created.id }, data: { videoStatus: "building", videoStartedAt: new Date() } });
        if (bundled) {
          await reelBackground(new Request("https://site.test/.netlify/functions/instagram-reel-background", { method: "POST", headers: { "x-reel-token": reelToken("build", created.id) }, body: JSON.stringify({ reelId: created.id, task: "build" }) }));
        } else await executeVideoBuild(created.id);
        const row = await prisma.instagramReel.findUniqueOrThrow({ where: { id: created.id } });
        assert.equal(row.videoStatus, "ready", `動画の状態: ${row.videoStatus} ${row.videoError ?? ""}`);
        return row;
      };

      // 音源があれば、BGMが入る(曲の名前が記録され、音が出る。作り直すたびに、動画のキーも変わる)
      const withBgm = await rebuild();
      assert.ok(withBgm.bgmName && /^test-[ab]$/.test(withBgm.bgmName), `BGMの名前: ${withBgm.bgmName}`);
      assert.notEqual(withBgm.videoKey, built.videoKey, "作り直すと、別のキー(CDNの古い動画が残らない)");
      keys.push(withBgm.videoKey!);
      const volume = await meanVolume(withBgm.videoUrl!);
      assert.ok(volume > -40 && volume < -3, `BGMの音量: ${volume}dB`);
      assert.equal((await realFetch(`${built.videoUrl}?t=${Date.now()}`)).status, 404, "古い動画は、消えている");
      const spans = await videoSpans(withBgm.videoUrl!);
      assert.ok(Math.abs(spans.audio - REEL_SECONDS) < 0.3 && Math.abs(spans.video - REEL_SECONDS) < 0.3, `音声・映像の長さ: ${JSON.stringify(spans)}`);
      console.log(`BGMあり: ${withBgm.bgmName}(平均音量 ${volume}dB)`);

      // 設定でオフにすれば、無音
      await prisma.instagramSetting.upsert({ where: { id: "default" }, update: { reelBgm: false }, create: { id: "default", reelBgm: false } });
      const off = await rebuild();
      assert.equal(off.bgmName, null);
      assert.ok((await meanVolume(off.videoUrl!)) < -80, "オフなら無音");
      keys.push(off.videoKey!);
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { reelBgm: true } });

      // 壊れた音源だけのときも、動画は無音で完成する(作成は止まらない)
      for (const key of keys.filter((k) => k.startsWith(`${bgmTestPrefix}/test-`))) await deleteFileFromR2(key);
      const brokenKey = `${bgmTestPrefix}/broken.mp3`;
      await putObjectToR2(brokenKey, Buffer.from("これは音声ではありません".repeat(200)), "audio/mpeg");
      keys.push(brokenKey);
      const broken = await rebuild();
      assert.equal(broken.bgmName, null, "壊れた音源は、無音で作り直す");
      assert.ok((await meanVolume(broken.videoUrl!)) < -80);
      keys.push(broken.videoKey!);
      await deleteFileFromR2(brokenKey);
      await rm(dir, { recursive: true, force: true });

      // 後のテストのために、元の状態(最初に作った動画)へ戻す
      await prisma.instagramReel.update({ where: { id: created.id }, data: { videoUrl: built.videoUrl, videoKey: built.videoKey, videoHash: built.videoHash } });
    }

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

    // 動画の枠は、カルーセルの枠とは別。ストーリーとリールも、別の枠(予定日時は、同じ種別の枠だけに数えられる)
    const { takenTimes } = await import("../src/lib/instagram/store");
    assert.ok(!(await takenTimes([])).some((t) => t.getTime() === afterApprove.scheduledAt!.getTime()), "ストーリーの予定は、カルーセルの枠に数えない");
    assert.ok((await takenReelTimes([], "story")).some((t) => t.getTime() === afterApprove.scheduledAt!.getTime()), "ストーリーの予定は、ストーリーの枠に数える");
    assert.ok(!(await takenReelTimes([], "reel")).some((t) => t.getTime() === afterApprove.scheduledAt!.getTime()), "ストーリーの予定は、リールの枠には数えない");

    // ── 定期実行 → バックグラウンド関数 → 投稿 ──
    await prisma.instagramReel.update({ where: { id: created.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });
    const due = await publishDuePosts(24_000);
    assert.equal(due.kind, "pending", "定期実行は、動画の投稿を依頼して、すぐに戻る");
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
    assert.equal(create!.body.media_type, "STORIES", "ストーリーとして投稿する");
    assert.equal(create!.body.video_url, built.videoUrl);
    assert.equal(create!.body.cover_url, undefined, "ストーリーには、表紙の指定がない");
    assert.equal(create!.body.share_to_feed, undefined, "ストーリーには、フィード表示の指定がない");
    assert.equal(create!.body.caption, undefined, "ストーリーには、キャプションがない");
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

    // ══ リール(投稿の内容を1枚にまとめた動画): 作成 → 部品 → 動画(BGM) → 承認 → 投稿(REELS) ══
    await prisma.instagramPost.update({ where: { id: post.id }, data: { script } });
    {
      const { summaryLayoutOf } = await import("../src/lib/instagram/reel/summary");
      const layout = summaryLayoutOf(script);
      assert.equal(layout.parts.length, 3 + script.slides.length + 1, "表紙・背景・見出し・項目・最後の一言");
      assert.equal(layout.parts[0].name, "cover");

      const made = await createReel(post.id, { kind: "reel" });
      assert.equal(made.sceneCount, layout.parts.length);
      await assert.rejects(() => createReel(post.id, { kind: "reel" }), /すでに/);
      const row0 = await prisma.instagramReel.findUniqueOrThrow({ where: { id: made.id } });
      assert.equal(row0.kind, "reel");
      assert.equal(row0.caption, "投稿のキャプション\n\n#未経験転職", "リールのキャプションは、フィード投稿のキャプションから始まる");
      // 同じ投稿に、ストーリーも作れる(別の種別)
      const sibling = await createReel(post.id, { kind: "story" });
      assert.notEqual(sibling.id, made.id);
      assert.equal(await prisma.instagramReel.count({ where: { postId: post.id } }), 2);
      await deleteReel(sibling.id);

      const target = await loadReelTarget(made.id);
      assert.equal(target.plan.layout?.durationSec, layout.durationSec);
      const t4 = Date.now();
      await Promise.all(Array.from({ length: Math.ceil(made.sceneCount / 2) }, (_, i) => i * 2).map((from) => renderReelPages(made.id, from, Math.min(2, made.sceneCount - from))));
      console.log(`リール: 部品の画像 ${made.sceneCount} 個を描きました(${Date.now() - t4}ms)`);
      await startVideoBuild(made.id);
      const row1 = await prisma.instagramReel.findUniqueOrThrow({ where: { id: made.id } });
      keys.push(...(row1.sceneKeys as string[]));
      assert.equal((row1.sceneKeys as string[]).length, made.sceneCount);

      // BGMの音源(あれば入る)を1曲置いて、組み立てる
      const { putObjectToR2 } = await import("../src/lib/r2");
      const bgmDir = await mkdtemp(join(tmpdir(), "bgm-reel-"));
      await runFfmpeg(["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=523:duration=30", "-ac", "2", join(bgmDir, "reel-test.wav")]);
      const bgmKey = `${bgmTestPrefix}/reel-test.wav`;
      await putObjectToR2(bgmKey, await readFile(join(bgmDir, "reel-test.wav")), "audio/wav");
      keys.push(bgmKey);
      await rm(bgmDir, { recursive: true, force: true });

      if (bundled) {
        await reelBackground(new Request("https://site.test/.netlify/functions/instagram-reel-background", { method: "POST", headers: { "x-reel-token": reelToken("build", made.id) }, body: JSON.stringify({ reelId: made.id, task: "build" }) }));
      } else await executeVideoBuild(made.id);
      const row2 = await prisma.instagramReel.findUniqueOrThrow({ where: { id: made.id } });
      assert.equal(row2.videoStatus, "ready", `動画の状態: ${row2.videoStatus} ${row2.videoError ?? ""}`);
      assert.equal(row2.videoHash, target.hash);
      assert.equal(row2.durationSec, layout.durationSec, "リールの長さは、項目の数で決まる");
      assert.ok(row2.bgmName === "reel-test", `BGM: ${row2.bgmName}`);
      keys.push(row2.videoKey!);
      const reelSpans = await videoSpans(row2.videoUrl!);
      assert.ok(Math.abs(reelSpans.video - layout.durationSec) < 0.3 && Math.abs(reelSpans.audio - layout.durationSec) < 0.3, `音声・映像の長さ: ${JSON.stringify(reelSpans)} (期待 ${layout.durationSec})`);
      assert.ok((await meanVolume(row2.videoUrl!)) > -40, "BGMが入っている");
      const cover = await realFetch(row2.coverUrl!);
      assert.equal(cover.status, 200);
      assert.equal(cover.headers.get("content-type"), "image/jpeg", "表紙は、JPEG");
      console.log(`リール: 動画 ${row2.durationSec}秒(BGM ${row2.bgmName})`);

      // 台本が変わると、動画は古くなる(承認できない)
      await prisma.instagramPost.update({ where: { id: post.id }, data: { script: { ...script, slides: script.slides.slice(0, 2).map((s, i) => (i === 0 ? { ...s, heading: "見出しを変えた" } : s)) } } });
      const staleReel = await approveReels([made.id]);
      assert.equal(staleReel.approved, 0);
      assert.match(staleReel.rejected[0].reason, /最新ではありません/);
      await prisma.instagramPost.update({ where: { id: post.id }, data: { script } });

      // 承認 → 予定は、リールの枠に入る
      await prisma.instagramSetting.upsert({ where: { id: "default" }, update: { igUserId: "ig-user-1", igUsername: "tester", accessToken: "token-1", weekdays: "0,1,2,3,4,5,6" }, create: { id: "default", igUserId: "ig-user-1", igUsername: "tester", accessToken: "token-1", weekdays: "0,1,2,3,4,5,6" } });
      await saveReelCaption(made.id, "リール用のキャプション\n\n#IT転職");
      const approvedReel = await approveReels([made.id]);
      assert.equal(approvedReel.approved, 1, JSON.stringify(approvedReel));
      const scheduled = (await prisma.instagramReel.findUniqueOrThrow({ where: { id: made.id } })).scheduledAt!;
      assert.ok((await takenReelTimes([], "reel")).some((t) => t.getTime() === scheduled.getTime()));
      assert.ok(!(await takenReelTimes([], "story")).some((t) => t.getTime() === scheduled.getTime()));

      // 投稿: REELS で、キャプション・表紙・フィード表示を付ける。設定を変えると、フィード表示も変わる
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { reelShareToFeed: false } });
      await prisma.instagramReel.update({ where: { id: made.id }, data: { scheduledAt: new Date(Date.now() - 60_000), creationId: null } });
      igCalls.length = 0;
      assert.equal((await publishReel(made.id, 12 * 60_000)).kind, "posted");
      const reelCreate = igCalls.find((c) => c.method === "POST" && c.path === "ig-user-1/media")!;
      assert.equal(reelCreate.body.media_type, "REELS");
      assert.equal(reelCreate.body.video_url, row2.videoUrl);
      assert.equal(reelCreate.body.cover_url, row2.coverUrl);
      assert.equal(reelCreate.body.caption, "リール用のキャプション\n\n#IT転職");
      assert.equal(reelCreate.body.share_to_feed, "false");
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { reelShareToFeed: true } });
      // ストーリー・リールの投稿(posted)は、元の投稿と一緒には消せない(履歴)
      const { deletePost } = await import("../src/lib/instagram/store");
      assert.equal(await deletePost(post.id), false);
      // 運用の指標は、リールだけを追う(ストーリーは対象外)
      assert.equal(await prisma.instagramReel.count({ where: { kind: "reel", status: "posted", mediaId: { not: null } } }), 1);
      // この後の自動作成の確認のため、リールを消す(投稿済みの行を、下書きに戻してから削除)
      await prisma.instagramReel.delete({ where: { id: made.id } });
    }

    // ── 自動作成(第2段階) ──
    const jst = (iso: string) => new Date(iso + "+09:00");
    const jstHour = (d: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", hour12: false }).format(d));
    {
      // 投稿予定の日時: 3時間後(時間帯内)/ 夜は翌朝 / 早朝はその日の朝 / 間に合わなければ、いまから10分後
      const base = { delayHours: 3, random: () => 0.5 };
      assert.equal(pickAutoReelTime({ ...base, postedAt: jst("2026-12-21T12:00:00"), now: jst("2026-12-21T12:05:00") }).getTime(), jst("2026-12-21T15:00:00").getTime());
      const night = pickAutoReelTime({ ...base, postedAt: jst("2026-12-21T20:30:00"), now: jst("2026-12-21T20:40:00") });
      assert.equal(night.getTime(), jst("2026-12-22T09:00:00").getTime(), "夜は、翌朝の8〜10時(乱数0.5なら9時)");
      const early = pickAutoReelTime({ ...base, postedAt: jst("2026-12-21T02:00:00"), now: jst("2026-12-21T02:10:00") });
      assert.equal(early.getTime(), jst("2026-12-21T09:00:00").getTime(), "早朝は、その日の朝");
      assert.equal(pickAutoReelTime({ ...base, postedAt: jst("2026-12-21T10:00:00"), now: jst("2026-12-21T15:00:00") }).getTime(), jst("2026-12-21T15:10:00").getTime(), "間に合わなければ、いまから10分後");
      assert.equal(pickAutoReelTime({ delayHours: 99, postedAt: jst("2026-12-21T08:00:00"), now: jst("2026-12-21T08:01:00"), random: () => 0 }).getTime(), jst("2026-12-21T20:00:00").getTime(), "時間は12時間まで(99を指定しても、8:00の12時間後の20:00)");

      // 投稿の関数は毎時0分に動くため、0分の少し後になる目安は、0分にそろえる。22:00ちょうどは当日
      const after = (postedAt: string, now: string) => pickAutoReelTime({ delayHours: 1, postedAt: jst(postedAt), now: jst(now), random: () => 0 }).getTime();
      assert.equal(after("2026-12-21T20:00:40", "2026-12-21T20:32:00"), jst("2026-12-21T21:00:00").getTime(), "20時の回の投稿は、21時の回");
      assert.equal(after("2026-12-21T21:00:40", "2026-12-21T21:32:00"), jst("2026-12-21T22:00:00").getTime(), "21時の回の投稿は、当日の22時の回");
      assert.equal(after("2026-12-21T20:49:00", "2026-12-21T21:30:00"), jst("2026-12-21T21:49:00").getTime(), "0分から離れた投稿は、そのまま1時間後");
      assert.equal(after("2026-12-21T21:20:00", "2026-12-21T21:30:00"), jst("2026-12-22T08:00:00").getTime(), "22時を過ぎるなら翌朝");
      assert.equal(after("2026-12-21T22:00:40", "2026-12-21T22:32:00"), jst("2026-12-22T08:00:00").getTime(), "22時の回の投稿は、翌朝");

      // 確認用のトークン
      assert.ok(verifyJobToken(REEL_AUTO_TOKEN_ID, reelAutoToken()));
      assert.ok(!verifyJobToken(REEL_AUTO_TOKEN_ID, "bad"));

      const dispatched: string[] = [];
      const dispatchBuild = async (id: string) => {
        dispatched.push(id);
        await executeVideoBuild(id);
      };
      const nowMs = Date.now();
      // 前の確認で使った投稿は、対象外(24時間より前)にしておく
      await prisma.instagramPost.update({ where: { id: post.id }, data: { postedAt: new Date(nowMs - 48 * 60 * 60 * 1000) } });
      const freshPost = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 5, script, caption: "自動用", status: "posted", postedAt: new Date(nowMs - 30 * 60 * 1000) } });
      const oldPost = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 6, script, caption: "古い投稿", status: "posted", postedAt: new Date(nowMs - 30 * 60 * 60 * 1000) } });
      const draftOnly = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 7, script, caption: "未投稿" } });

      // 設定がオフなら、何もしない
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { storyAuto: false, reelAuto: false } });
      assert.equal((await runReelAutoTick({ dispatchBuild })).kind, "disabled");
      assert.equal(dispatched.length, 0);

      // ストーリーだけオンにすると、直近に投稿した1件だけが、ストーリーになる(古い投稿・未投稿は対象外)
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { storyAuto: true, storyDelayHours: 3 } });
      const t3 = Date.now();
      const tick = await runReelAutoTick({ dispatchBuild });
      assert.equal(tick.kind, "started", JSON.stringify(tick));
      console.log(`自動作成: ${Date.now() - t3}ms`);
      assert.equal(dispatched.length, 1);
      const autoReel = await prisma.instagramReel.findUniqueOrThrow({ where: { postId_kind: { postId: freshPost.id, kind: "story" } } });
      assert.equal(autoReel.auto, true);
      assert.equal(await prisma.instagramReel.count({ where: { postId: freshPost.id, kind: "reel" } }), 0, "リールの自動作成はオフなので、作らない");
      assert.equal(autoReel.videoStatus, "ready", `動画の状態: ${autoReel.videoStatus} ${autoReel.videoError ?? ""}`);
      assert.match(autoReel.caption, /フィードの投稿をチェック/);
      keys.push(...(autoReel.sceneKeys as string[]), autoReel.videoKey!);
      // 動画ができたら、自動で承認され、フィード投稿の3時間後(時間帯の外なら、翌朝)が予定になる
      assert.equal(autoReel.status, "approved");
      assert.ok(autoReel.scheduledAt);
      // 目安が0分の少し後(15分未満)なら、0分にそろえる(投稿する関数が毎時0分に動くため)
      const raw = freshPost.postedAt!.getTime() + 3 * 60 * 60 * 1000;
      const past = raw % (60 * 60 * 1000);
      const wanted = new Date(past < 15 * 60 * 1000 ? raw - past : raw);
      const sched = autoReel.scheduledAt!;
      if (jstHour(wanted) >= 8 && jstHour(wanted) < 22 && wanted.getTime() > nowMs + 10 * 60 * 1000) assert.equal(sched.getTime(), wanted.getTime(), "3時間後");
      else assert.ok(jstHour(sched) >= 8 && jstHour(sched) <= 22, "時間帯の中");
      assert.ok(sched.getTime() >= nowMs + 9 * 60 * 1000, "いまより先");
      assert.equal(await prisma.instagramReel.count({ where: { postId: { in: [oldPost.id, draftOnly.id] } } }), 0);

      // もう対象が無いので、2回目は何もしない
      assert.equal((await runReelAutoTick({ dispatchBuild })).kind, "none");
      assert.equal(dispatched.length, 1);

      // 設定が、作っている間にオフになったら、承認しない(承認待ちのまま)
      await prisma.instagramPost.update({ where: { id: oldPost.id }, data: { postedAt: new Date() } });
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { storyAuto: true } });
      const second = await runReelAutoTick({
        dispatchBuild: async (id) => {
          await prisma.instagramSetting.update({ where: { id: "default" }, data: { storyAuto: false } });
          await executeVideoBuild(id);
        },
      });
      assert.equal(second.kind, "started");
      const secondReel = await prisma.instagramReel.findUniqueOrThrow({ where: { postId_kind: { postId: oldPost.id, kind: "story" } } });
      keys.push(...(secondReel.sceneKeys as string[]), ...(secondReel.videoKey ? [secondReel.videoKey] : []));
      assert.equal(secondReel.videoStatus, "ready");
      assert.equal(secondReel.status, "draft", "設定がオフなら、自動承認しない");

      // 自動作成のストーリーは、ストーリーとして投稿される
      await prisma.instagramReel.update({ where: { id: autoReel.id }, data: { scheduledAt: new Date(Date.now() - 60_000), creationId: null } });
      igCalls.length = 0;
      assert.equal((await publishReel(autoReel.id, 12 * 60_000)).kind, "posted");
      assert.equal(igCalls.find((c) => c.path === "ig-user-1/media")!.body.media_type, "STORIES");

      // ── リールの自動作成: ストーリーとリールの両方がオンなら、1回の実行に1件ずつ(ストーリー → リール) ──
      await prisma.instagramSetting.update({ where: { id: "default" }, data: { storyAuto: true, reelAuto: true, reelDelayHours: 3 } });
      const bothPost = await prisma.instagramPost.create({ data: { articleId: article.id, variant: 8, script, caption: "両方用", status: "posted", postedAt: new Date(Date.now() - 20 * 60 * 1000) } });
      // ストーリーが無い投稿は bothPost だけ(先に、そのストーリー)。リールが無い投稿は、freshPost・oldPost・bothPost の3つ(古い投稿から)
      const seen: string[] = [];
      for (let i = 0; i < 8; i++) {
        const tickBoth = await runReelAutoTick({ dispatchBuild });
        if (tickBoth.kind !== "started") {
          assert.equal(tickBoth.kind, "none", JSON.stringify(tickBoth));
          break;
        }
        const row = await prisma.instagramReel.findUniqueOrThrow({ where: { id: tickBoth.reelId } });
        assert.equal(tickBoth.reelKind, row.kind);
        assert.equal(row.videoStatus, "ready", `動画の状態: ${row.videoStatus} ${row.videoError ?? ""}`);
        assert.equal(row.status, "approved", "動画ができたら、自動で承認される");
        keys.push(...(row.sceneKeys as string[]), ...(row.videoKey ? [row.videoKey] : []));
        seen.push(row.kind);
      }
      assert.deepEqual(seen, ["story", "reel", "reel", "reel"], "1回に1件。ストーリーが先、そのあとリール");
      assert.equal(await prisma.instagramReel.count({ where: { postId: bothPost.id } }), 2, "同じ投稿に、ストーリーとリールの両方ができる");
    }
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

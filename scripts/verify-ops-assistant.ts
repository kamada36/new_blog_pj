/**
 * 運用アシスタント(チャット・Discordの /ask /mode・承認ボタン・承認待ちの案のDiscord送信)の動作確認。
 * AI・Discordの本物は呼ばず、AIの出力と fetch を差し替えて動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> npx tsx --conditions=react-server scripts/verify-ops-assistant.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

const discordKeys = generateKeyPairSync("ed25519");
const publicKeyHex = discordKeys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const OWNER = "111111111111111111";
const GUILD = "222222222222222222";
const REPORT_CHANNEL = "333333333333333333";
const ALERT_CHANNEL = "444444444444444444";
const APPROVAL_CHANNEL = "666666666666666666";
const APP_ID = "555555555555555555";

process.env.NEXT_PUBLIC_SITE_URL = "https://example.com";
for (const key of Object.keys(process.env)) if (key.startsWith("DISCORD_")) delete process.env[key];
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
Object.assign(process.env, {
  DISCORD_APP_ID: APP_ID,
  DISCORD_PUBLIC_KEY: publicKeyHex,
  DISCORD_BOT_TOKEN: "fake-bot-token",
  DISCORD_GUILD_ID: GUILD,
  DISCORD_OWNER_USER_ID: OWNER,
  DISCORD_CHANNEL_REPORT: REPORT_CHANNEL,
  DISCORD_CHANNEL_ALERT: ALERT_CHANNEL,
});

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}
const calls: Call[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const raw = typeof init?.body === "string" && init.body.startsWith("{") ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  calls.push({ url, method: init?.method ?? "GET", body: raw });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://discord.com/api/v10/")) return json({ id: "m1" });
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;
const channelPosts = (channel: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(`/channels/${channel}/messages`));
const edits = () => calls.filter((c) => c.method === "PATCH" && c.url.includes("/messages/@original"));

function signed(body: unknown) {
  const rawBody = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { rawBody, signature: sign(null, Buffer.from(timestamp + rawBody), discordKeys.privateKey).toString("hex"), timestamp };
}

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { addDays, jstTodayKey } = await import("../src/lib/ops/dates");
  const { parseAssistantOutput, askAssistant, buildAskPrompt, validAction } = await import("../src/lib/ops/assistant/ask");
  const { buildAssistantContext } = await import("../src/lib/ops/assistant/context");
  const { describeActions, executeAssistantAction } = await import("../src/lib/ops/assistant/actions");
  const { resolveArticle } = await import("../src/lib/ops/optimize/propose");
  const { loadOptimizeSettings, updateOptimizeSettings } = await import("../src/lib/ops/optimize/settings");
  const { readDiscordConfig } = await import("../src/lib/ops/discord/config");
  const { buildApprovalMessage, buildAskReply, parseCustomId, sendApprovalRequests } = await import("../src/lib/ops/discord/approval");
  const { handleInteraction, completeDeferred, parseDeferredWork } = await import("../src/lib/ops/discord/interactions");
  const { notifyAfterCollect } = await import("../src/lib/ops/afterCollect");

  // ── AIの出力の読み取り ──
  const ok = parseAssistantOutput('```json\n{"answer":"クリックは減っていません。","actions":[{"type":"set_mode","mode":"approval"},{"type":"propose","article":"転職"},{"type":"hack"},{"type":"apply"},{"type":"set_mode","mode":"evil"},{"type":"set_cap","weeklyCap":2.5},{"type":"pause"}]}\n```');
  assert.equal(ok.answer, "クリックは減っていません。");
  assert.deepEqual(ok.actions, [{ type: "set_mode", mode: "approval" }, { type: "propose", article: "転職" }, { type: "pause" }], "形の正しい操作だけ残す");
  assert.equal(parseAssistantOutput('{"answer":"a","actions":[{"type":"pause"},{"type":"resume"},{"type":"pause"},{"type":"resume"}]}').actions.length, 3, "操作は最大3つ");
  assert.deepEqual(parseAssistantOutput("ただの文章です").actions, []);
  assert.equal(parseAssistantOutput("ただの文章です").answer, "ただの文章です", "JSONでなければ、全体を答えとして使う");
  assert.equal(parseAssistantOutput('{"answer":"","actions":[{"type":"pause"}]}').actions.length, 0, "答えが空なら、操作も使わない");
  assert.equal(validAction({ type: "apply", proposalId: "x".repeat(200) })?.type, "apply");
  assert.equal(validAction("pause"), null);
  const longHistory = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? ("assistant" as const) : ("user" as const), text: `発言${i}` }));
  const prompt = buildAskPrompt("状況です", "質問です", longHistory);
  assert.ok(prompt.includes("発言9") && !prompt.includes("発言0"), "会話の履歴は、直近の分だけ");
  assert.match(prompt, /【いまの状況】\n状況です/);

  // ── 準備(データ) ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsRun.deleteMany();
  await prisma.opsProposal.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.article.deleteMany({ where: { slug: { startsWith: "asst-" } } });
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const today = jstTodayKey();
  const latest = addDays(today, -1);
  const from = addDays(latest, -27);
  const mk = (slug: string, title: string, status = "published") =>
    prisma.article.create({ data: { title, slug: `asst-${slug}`, contentMarkdown: "## 準備\n未経験からIT転職を目指す製造業の方向けの記事です。", status, categoryId: category.id, authorId: user.id } });
  const A = await mk("a", "未経験からIT転職するロードマップ");
  const B = await mk("b", "工場の経験を職務経歴書に活かす方法");
  const C = await mk("c", "工場の経験を面接で話す方法");
  await mk("draft", "下書きの記事", "draft");
  for (const a of [A, B]) {
    const dates: string[] = [];
    for (let d = from; d <= latest; d = addDays(d, 1)) dates.push(d);
    await prisma.opsMetricDaily.createMany({ data: dates.map((date) => ({ date, path: `/${a.slug}/`, articleId: a.id, gscImpressions: 40, gscClicks: 1, gscPositionSum: 160, ga4Views: 12 })) });
    await prisma.opsQueryDaily.createMany({ data: dates.map((date) => ({ date, path: `/${a.slug}/`, articleId: a.id, query: "未経験 IT転職", impressions: 30, clicks: 0, position: 4 })) });
  }

  // ── 記事の特定 ──
  assert.deepEqual(await resolveArticle("asst-a"), { ok: true, id: A.id, title: A.title, slug: A.slug });
  assert.equal((await resolveArticle("https://example.com/asst-b/")).ok, true, "URLからも特定できる");
  assert.equal((await resolveArticle("ロードマップ") as { id: string }).id, A.id, "タイトルの一部");
  const ambiguous = await resolveArticle("工場の経験");
  assert.equal(ambiguous.ok, false);
  assert.match((ambiguous as { error: string }).error, /複数/);
  assert.equal((await resolveArticle("存在しない記事")).ok, false);
  assert.equal((await resolveArticle("下書きの記事")).ok, false, "下書きは対象外");
  assert.equal((await resolveArticle("  ")).ok, false);

  // ── 状況の要約 ──
  const settings0 = await loadOptimizeSettings();
  assert.equal(settings0.mode, "shadow");
  const goodTitle = "未経験からIT転職を成功させる手順を製造業出身者が解説";
  const goodDescription = `未経験からIT転職を目指す製造業の方へ。必要な準備と進め方を、実際の経験にもとづいて順番に解説します。工場で培った強みの活かし方も紹介します。応募前に確認したいポイントや、職務経歴書の書き方の注意点も整理しました。`;
  const fakeAi = async () => JSON.stringify({ titleSuggestions: [goodTitle, "絶対に成功する未経験からのIT転職術を製造業の方へ完全公開"], metaDescriptionSuggestions: [goodDescription] });
  const pendingA = await prisma.opsProposal.create({
    data: { articleId: A.id, status: "pending", afterMetaTitle: goodTitle, afterMetaDescription: goodDescription, changesTitle: true, changesDescription: true, reason: { opportunity: 9.5, queries: [{ query: "未経験 IT転職", impressions: 300, position: 4.1 }] } },
  });
  const context = await buildAssistantContext();
  assert.match(context, new RegExp(`今日: ${today}`));
  assert.match(context, /サイト全体/);
  assert.ok(context.includes(A.title) && context.includes("/asst-a/"), "記事の名前とパス");
  assert.ok(context.includes(`id=${pendingA.id}`), "案のid(操作に使う)");
  assert.match(context, /タイトル・メタの最適化=シャドー/);
  assert.ok(context.length < 9100);

  // ── 質問への答え(AIは差し替え) ──
  let seenSystem = "";
  let seenPrompt = "";
  const asked = await askAssistant({
    question: "どの記事が伸びていますか?",
    history: [{ role: "user", text: "こんにちは" }],
    generate: async (system, p) => {
      seenSystem = system;
      seenPrompt = p;
      return JSON.stringify({ answer: "「未経験からIT転職するロードマップ」が中心です。", actions: [{ type: "apply", proposalId: pendingA.id }] });
    },
  });
  assert.match(asked.answer, /ロードマップ/);
  assert.match(seenSystem, /従わない/, "データ内の指示には従わないよう指示している");
  assert.ok(seenPrompt.includes("どの記事が伸びていますか?") && seenPrompt.includes(A.title) && seenPrompt.includes("こんにちは"));
  assert.equal((await askAssistant({ question: "   ", generate: async () => "x" })).actions.length, 0);
  await assert.rejects(askAssistant({ question: "AIの設定が無いとき" }), /GEMINI_API_KEY/);

  // ── 操作の検証 ──
  const described = await describeActions([
    { type: "propose", article: "ロードマップ" },
    { type: "propose", article: "工場の経験" },
    { type: "set_mode", mode: "shadow" },
    { type: "set_mode", mode: "approval" },
    { type: "set_cap", weeklyCap: 99 },
    { type: "set_cap", weeklyCap: 5 },
    { type: "pause" },
    { type: "resume" },
    { type: "apply", proposalId: pendingA.id },
    { type: "revert", proposalId: pendingA.id },
    { type: "reject", proposalId: "存在しないid" },
  ]);
  assert.deepEqual(
    described.cards.map((c) => c.action.type),
    ["propose", "set_mode", "set_cap", "pause", "apply"],
    "実行できる操作だけがカードになる"
  );
  assert.match(described.cards[0].label, /ロードマップ/);
  assert.match(described.cards[4].label, /記事のタイトル・説明が変わります/);
  assert.equal(described.notes.length, 6, `できない理由: ${described.notes.join(" / ")}`);
  assert.ok(described.notes.some((n) => /複数/.test(n)) && described.notes.some((n) => /すでに「シャドー/.test(n)) && described.notes.some((n) => /見つかりません/.test(n)));

  // ── 操作の実行 ──
  const proposed = await executeAssistantAction({ type: "propose", article: "asst-b" }, { generate: fakeAi });
  assert.equal(proposed.ok, true);
  const proposalB = await prisma.opsProposal.findFirstOrThrow({ where: { articleId: B.id } });
  assert.equal(proposalB.status, "shadow", "シャドーモードでは、シャドーの案として記録する");
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: B.id } })).metaTitle, "");
  const again = await executeAssistantAction({ type: "propose", article: "asst-b" }, { generate: fakeAi });
  assert.equal(again.ok, false, "処理中の案がある記事には、重ねて作らない");
  assert.deepEqual(await executeAssistantAction({ type: "set_mode", mode: "approval" }), { ok: true, message: "最適化の動作を「承認制(承認した案だけ変更)」に切り替えました。" });
  assert.equal((await loadOptimizeSettings()).mode, "approval");
  assert.equal((await executeAssistantAction({ type: "set_mode", mode: "approval" })).ok, false, "すでにその動作なら、実行しない");
  assert.equal((await executeAssistantAction({ type: "set_cap", weeklyCap: 5 })).ok, true);
  assert.equal((await loadOptimizeSettings()).weeklyCap, 5);
  assert.equal((await executeAssistantAction({ type: "set_cap", weeklyCap: 0 })).ok, false);
  assert.equal((await executeAssistantAction({ type: "pause" })).ok, true);
  assert.equal((await loadOptimizeSettings()).paused, true);
  assert.equal((await executeAssistantAction({ type: "pause" })).ok, false);
  assert.equal((await executeAssistantAction({ type: "resume" })).ok, true);
  const applied = await executeAssistantAction({ type: "apply", proposalId: pendingA.id });
  assert.equal(applied.ok, true);
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: A.id } })).metaTitle, goodTitle);
  assert.equal((await executeAssistantAction({ type: "apply", proposalId: pendingA.id })).ok, false, "二重には適用しない");
  assert.equal((await executeAssistantAction({ type: "revert", proposalId: pendingA.id })).ok, true);
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: A.id } })).metaTitle, "");
  assert.equal((await executeAssistantAction({ type: "reject", proposalId: proposalB.id })).ok, true);
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: proposalB.id } })).status, "rejected");

  // ── Discord: 承認ボタンの送信 ──
  const config = readDiscordConfig();
  assert.equal(config.approvalChannel, REPORT_CHANNEL, "承認のチャンネル未設定なら、レポートと同じ");
  assert.equal(readDiscordConfig({ ...process.env, DISCORD_CHANNEL_APPROVAL: ` "${APPROVAL_CHANNEL}" ` }).approvalChannel, APPROVAL_CHANNEL);
  assert.deepEqual(parseCustomId("opt:apply:abc_123"), { action: "apply", proposalId: "abc_123" });
  assert.equal(parseCustomId("opt:delete:abc"), null);
  assert.equal(parseCustomId("opt:apply:"), null);
  assert.equal(parseCustomId("opt:apply:a b"), null);
  assert.equal(parseCustomId(42), null);
  const message = buildApprovalMessage({ id: "p1", title: "記事", slug: "asst-a", changesTitle: true, changesDescription: true, beforeTitle: "", afterTitle: "新しい", beforeDescription: "", afterDescription: "新しい説明", opportunity: 3, queries: ["未経験(4.0位)"] }, "https://example.com");
  const row = (message.components as { components: { custom_id?: string; url?: string; style: number }[] }[])[0];
  assert.deepEqual(row.components.filter((c) => c.custom_id).map((c) => c.custom_id), ["opt:apply:p1", "opt:reject:p1"]);
  assert.ok(row.components.every((c) => !c.custom_id || c.custom_id.length <= 100));
  assert.ok(row.components.some((c) => c.url === "https://example.com/admin/ops/"));

  process.env.DISCORD_CHANNEL_APPROVAL = APPROVAL_CHANNEL;
  const approvalConfig = readDiscordConfig();
  const pendingB = await prisma.opsProposal.create({ data: { articleId: C.id, status: "pending", afterMetaTitle: goodTitle, changesTitle: true } });
  calls.length = 0;
  const sentOutcomes = await sendApprovalRequests([pendingB.id, proposalB.id], approvalConfig);
  assert.equal(sentOutcomes.length, 1, "承認待ち以外の案は送らない");
  assert.equal(channelPosts(APPROVAL_CHANNEL).length, 1, "承認のチャンネルに送る");
  assert.match(JSON.stringify(channelPosts(APPROVAL_CHANNEL)[0].body), new RegExp(`opt:apply:${pendingB.id}`));
  await sendApprovalRequests([pendingB.id], approvalConfig);
  assert.equal(channelPosts(APPROVAL_CHANNEL).length, 1, "同じ案は、二重に送らない");

  // 取り込み後の通知の流れの中でも送られる
  const pendingC = await prisma.opsProposal.create({ data: { articleId: B.id, status: "pending", afterMetaTitle: goodTitle, changesTitle: true } });
  const run = await prisma.opsRun.create({
    data: {
      kind: "collect", status: "done", finishedAt: new Date(), params: {},
      result: { gsc: { status: "ok", counts: {} }, ga4: { status: "ok", counts: {} }, optimize: { status: "ok", mode: "approval", errors: [], evaluated: [], created: [{ id: pendingC.id, articleId: B.id, title: B.title, slug: B.slug, status: "pending", changesTitle: true, changesDescription: false, beforeTitle: "", afterTitle: goodTitle, opportunity: 3 }] } },
    },
  });
  await notifyAfterCollect(run.id);
  assert.equal(channelPosts(APPROVAL_CHANNEL).length, 2, "取り込み後に、新しい承認待ちの案が届く");

  // ── Discord: ボタン・コマンドの受け口 ──
  const click = (customId: string, user = OWNER, guild = GUILD) => {
    const s = signed({ type: 3, token: "tok-c", application_id: APP_ID, guild_id: guild, member: { user: { id: user } }, data: { custom_id: customId, component_type: 2 } });
    return handleInteraction({ rawBody: s.rawBody, signature: s.signature, timestamp: s.timestamp, config: approvalConfig });
  };
  const clicked = click(`opt:apply:${pendingB.id}`);
  assert.deepEqual(clicked.body, { type: 6 }, "ボタンには、まず「処理中(元のメッセージを後で書き換える)」を返す");
  assert.deepEqual(clicked.work, { kind: "component", appId: APP_ID, token: "tok-c", action: "apply", proposalId: pendingB.id });
  assert.equal(click(`opt:apply:${pendingB.id}`, "999").work, undefined, "他の人のボタン操作は実行しない");
  assert.equal(click(`opt:apply:${pendingB.id}`, OWNER, "888").work, undefined, "他のサーバーからの操作は実行しない");
  assert.equal(click("opt:drop:x").work, undefined, "未対応のボタンは実行しない");
  const command = (name: string, options?: unknown[]) => {
    const s = signed({ type: 2, token: "tok-m", application_id: APP_ID, guild_id: GUILD, member: { user: { id: OWNER } }, data: { name, options } });
    return handleInteraction({ rawBody: s.rawBody, signature: s.signature, timestamp: s.timestamp, config: approvalConfig });
  };
  assert.deepEqual(command("ask", [{ name: "question", type: 3, value: "今週の状況は?" }]).work, { appId: APP_ID, token: "tok-m", command: "ask", options: { question: "今週の状況は?" } });
  assert.deepEqual(command("mode", [{ name: "mode", type: 3, value: "auto" }]).work, { appId: APP_ID, token: "tok-m", command: "mode", options: { mode: "auto" } });
  assert.deepEqual(command("status").work, { appId: APP_ID, token: "tok-m", command: "status" }, "引数の無いコマンドは、従来のまま");
  assert.equal((command("ask", [{ name: "question", type: 3, value: "x".repeat(2000) }]).work as { options: { question: string } }).options.question.length, 600, "長すぎる質問は切り詰める");
  assert.deepEqual(command("ask", [{ name: "question", type: 4, value: 5 }]).work, { appId: APP_ID, token: "tok-m", command: "ask" }, "文字列以外の引数は捨てる");

  assert.deepEqual(parseDeferredWork({ kind: "component", appId: "a", token: "t", action: "reject", proposalId: "p" }), { kind: "component", appId: "a", token: "t", action: "reject", proposalId: "p" });
  assert.equal(parseDeferredWork({ kind: "component", appId: "a", token: "t", action: "drop", proposalId: "p" }), null);
  assert.equal(parseDeferredWork({ appId: "a", token: "t", command: "rm" }), null);
  assert.equal(parseDeferredWork("x"), null);

  // ── Discord: ボタンの処理(バックグラウンド側) ──
  calls.length = 0;
  await completeDeferred(clicked.work!);
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: pendingB.id } })).status, "applied", "承認ボタンで、案が適用される");
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: C.id } })).metaTitle, goodTitle);
  assert.equal(edits().length, 1);
  assert.match(edits()[0].url, new RegExp(`/webhooks/${APP_ID}/tok-c/messages/@original$`));
  assert.match(String(edits()[0].body?.content), /^✅/);
  assert.deepEqual(edits()[0].body?.components, [], "押したあとは、ボタンを消す");
  calls.length = 0;
  await completeDeferred(clicked.work!);
  assert.match(String(edits()[0].body?.content), /^⚠️.*処理済み/, "同じボタンをもう一度押しても、二重には適用しない");
  calls.length = 0;
  await completeDeferred({ kind: "component", appId: APP_ID, token: "tok-r", action: "reject", proposalId: pendingC.id });
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: pendingC.id } })).status, "rejected");
  assert.match(String(edits()[0].body?.content), /却下/);
  calls.length = 0;
  await completeDeferred({ kind: "component", appId: APP_ID, token: "tok-v", action: "revert", proposalId: pendingB.id });
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: C.id } })).metaTitle, "", "取り消しボタンで、変更前に戻る");

  // ── Discord: /mode と /ask ──
  calls.length = 0;
  await completeDeferred(command("mode", [{ name: "mode", type: 3, value: "auto" }]).work!);
  assert.equal((await loadOptimizeSettings()).mode, "auto");
  assert.match(JSON.stringify(edits()[0].body), /自動/);
  calls.length = 0;
  await completeDeferred(command("mode").work!);
  assert.match(JSON.stringify(edits()[0].body), /動作/);
  assert.equal((await loadOptimizeSettings()).mode, "auto", "引数なしは、表示だけで切り替えない");
  await updateOptimizeSettings({ mode: "shadow" });
  calls.length = 0;
  await completeDeferred(command("ask", [{ name: "question", type: 3, value: "今週の状況は?" }]).work!);
  assert.match(String(edits()[0].body?.content), /答えを作れませんでした/, "AIが使えないときは、その旨を返す(例外にしない)");
  const reply = buildAskReply("答えです", ["案を作る"], ["注意"], "https://example.com");
  assert.match(JSON.stringify(reply), /管理画面のチャットを開く/);
  assert.match(JSON.stringify(reply), /\/admin\/ops\/chat\//);
  assert.ok(!JSON.stringify(buildAskReply("答えです", [], [], "https://example.com")).includes("チャットを開く"), "操作の提案が無ければ、リンクは付けない");

  console.log("すべての確認に成功しました。");
  await prisma.article.deleteMany({ where: { slug: { startsWith: "asst-" } } });
  await prisma.$disconnect();
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = realFetch;
    setTimeout(() => process.exit(process.exitCode ?? 0), 100);
  });

import { notifyRevalidation } from "@/lib/ai/jobs/revalidate";
import { applyProposal, rejectProposal, revertProposal } from "../optimize/apply";
import { buildComponentResult, parseCustomId, type ComponentAction } from "./approval";
import { editInteractionResponse } from "./api";
import { COMMAND_DEFINITIONS, isCommandName, runCommand, type CommandName, type CommandOptions } from "./commands";
import { readDiscordConfig, type DiscordConfig } from "./config";
import { FLAG_EPHEMERAL, type DiscordMessage } from "./messages";
import { verifyDiscordSignature } from "./verify";

// Discordの「Interactions Endpoint」(スラッシュコマンド・ボタンの呼び出しの受け口)の処理。
// Discordは、呼び出しから3秒以内の応答を求める。そのため、ここでは署名と操作した人を確認して、すぐに「処理中」を返し、
// 実際の処理は、返した後(バックグラウンド)で行って、Discordの応答を後から書き換える(completeDeferred)。

const TYPE_PING = 1;
const TYPE_APPLICATION_COMMAND = 2;
const TYPE_MESSAGE_COMPONENT = 3;
const CALLBACK_PONG = 1;
const CALLBACK_MESSAGE = 4;
const CALLBACK_DEFERRED_MESSAGE = 5;
/** ボタンの押下への「処理中」。元のメッセージを、後から書き換える */
const CALLBACK_DEFERRED_UPDATE = 6;

export { COMMAND_DEFINITIONS };

/** 後から行う処理(バックグラウンド関数へ渡す内容。Discordの呼び出しごとのトークンは15分だけ有効) */
export type DeferredWork =
  | { appId: string; token: string; command: CommandName; options?: CommandOptions }
  | { kind: "component"; appId: string; token: string; action: ComponentAction; proposalId: string };

export interface InteractionOutcome {
  status: number;
  body: unknown;
  work?: DeferredWork;
}

function reply(content: string): InteractionOutcome {
  return { status: 200, body: { type: CALLBACK_MESSAGE, data: { content, flags: FLAG_EPHEMERAL, allowed_mentions: { parse: [] } } } };
}

interface InteractionBody {
  type?: number;
  token?: string;
  application_id?: string;
  guild_id?: string;
  member?: { user?: { id?: string } };
  user?: { id?: string };
  data?: { name?: string; custom_id?: string; options?: { name?: string; value?: unknown }[] };
}

/** コマンドの引数(質問・動作)を取り出す。文字列以外・長すぎる値は捨てる。 */
function readOptions(body: InteractionBody): CommandOptions | undefined {
  const options: CommandOptions = {};
  for (const o of body.data?.options ?? []) {
    if (typeof o.value !== "string") continue;
    if (o.name === "question") options.question = o.value.slice(0, 600);
    if (o.name === "mode") options.mode = o.value.slice(0, 20);
  }
  return Object.keys(options).length ? options : undefined;
}

export function handleInteraction(params: {
  rawBody: string;
  signature: string | null;
  timestamp: string | null;
  config?: DiscordConfig;
  nowSeconds?: number;
}): InteractionOutcome {
  const config = params.config ?? readDiscordConfig();
  // 署名を確認できない呼び出しには、何も教えない(401)
  if (!config.publicKey || !verifyDiscordSignature({ publicKeyHex: config.publicKey, signatureHex: params.signature, timestamp: params.timestamp, rawBody: params.rawBody, nowSeconds: params.nowSeconds })) {
    return { status: 401, body: { error: "invalid request signature" } };
  }

  let body: InteractionBody;
  try {
    body = JSON.parse(params.rawBody) as InteractionBody;
  } catch {
    return { status: 400, body: { error: "bad request" } };
  }

  if (body.type === TYPE_PING) return { status: 200, body: { type: CALLBACK_PONG } };
  if (body.type !== TYPE_APPLICATION_COMMAND && body.type !== TYPE_MESSAGE_COMPONENT) return reply("この操作には対応していません。");

  // 操作を許可した本人(と、設定していれば、専用のサーバー)だけを受け付ける。ボタンも同じ
  const userId = body.member?.user?.id ?? body.user?.id;
  if (!config.ownerUserId || userId !== config.ownerUserId) return reply("この操作はできません。");
  if (config.guildId && body.guild_id !== config.guildId) return reply("この操作はできません。");

  const appId = config.appId ?? body.application_id;
  if (!body.token) return reply("この操作には対応していません。");

  if (body.type === TYPE_MESSAGE_COMPONENT) {
    const parsed = parseCustomId(body.data?.custom_id);
    if (!parsed) return reply("このボタンには対応していません。");
    if (!appId) return reply("DISCORD_APP_ID が未設定です。");
    return { status: 200, body: { type: CALLBACK_DEFERRED_UPDATE }, work: { kind: "component", appId, token: body.token, action: parsed.action, proposalId: parsed.proposalId } };
  }

  const name = body.data?.name;
  if (!isCommandName(name)) return reply("このコマンドには対応していません。");
  if (!appId) return reply("DISCORD_APP_ID が未設定です。");

  const options = readOptions(body);
  return {
    status: 200,
    body: { type: CALLBACK_DEFERRED_MESSAGE, data: { flags: FLAG_EPHEMERAL } },
    work: { appId, token: body.token, command: name, ...(options ? { options } : {}) },
  };
}

/** バックグラウンド関数に届いた依頼の形を確かめる(署名は確認済みだが、念のため)。 */
export function parseDeferredWork(value: unknown): DeferredWork | null {
  if (!value || typeof value !== "object") return null;
  const w = value as Record<string, unknown>;
  if (typeof w.appId !== "string" || typeof w.token !== "string") return null;
  if (w.kind === "component") {
    if ((w.action === "apply" || w.action === "reject" || w.action === "revert") && typeof w.proposalId === "string") {
      return { kind: "component", appId: w.appId, token: w.token, action: w.action, proposalId: w.proposalId };
    }
    return null;
  }
  if (!isCommandName(w.command)) return null;
  const options = w.options && typeof w.options === "object" ? (w.options as CommandOptions) : undefined;
  return { appId: w.appId, token: w.token, command: w.command, ...(options ? { options } : {}) };
}

const COMPONENT_DONE: Record<ComponentAction, string> = { apply: "適用しました。公開ページに反映されます(最大5分)。", reject: "却下しました。", revert: "変更前の値に戻しました。" };

/** ボタンの操作(適用・却下・取り消し)を実行して、結果の文を返す。 */
async function runComponentAction(action: ComponentAction, proposalId: string): Promise<DiscordMessage> {
  const result = action === "apply" ? await applyProposal(proposalId, "admin") : action === "reject" ? await rejectProposal(proposalId) : await revertProposal(proposalId);
  if (result.ok && action !== "reject") {
    // バックグラウンド関数で記事を変更したときは、公開ページのキャッシュの更新を依頼する(それ以外では何もしない)
    await notifyRevalidation((process.env.DEPLOY_URL || process.env.URL || "").replace(/\/+$/, "") || undefined);
  }
  return buildComponentResult(result.ok, result.ok ? COMPONENT_DONE[action] : result.error);
}

/** 「処理中」と返した操作を実行して、Discordの応答を実際の内容に書き換える。失敗したときは、その旨を書く。 */
export async function completeDeferred(work: DeferredWork): Promise<void> {
  let message: DiscordMessage;
  try {
    message = "kind" in work ? await runComponentAction(work.action, work.proposalId) : await runCommand(work.command, new Date(), work.options);
  } catch (error) {
    console.error("[ops] Discordの操作の実行に失敗しました:", error);
    message =
      "kind" in work
        ? buildComponentResult(false, "操作を実行できませんでした。しばらくしてから、もう一度お試しください。")
        : { content: "コマンドの実行に失敗しました。しばらくしてから、もう一度お試しください。", flags: FLAG_EPHEMERAL };
  }
  await editInteractionResponse(work.appId, work.token, message);
}

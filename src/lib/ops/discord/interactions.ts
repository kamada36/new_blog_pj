import { editInteractionResponse } from "./api";
import { COMMAND_DEFINITIONS, isCommandName, runCommand, type CommandName } from "./commands";
import { readDiscordConfig, type DiscordConfig } from "./config";
import { FLAG_EPHEMERAL, type DiscordMessage } from "./messages";
import { verifyDiscordSignature } from "./verify";

// Discordの「Interactions Endpoint」(スラッシュコマンドの呼び出しの受け口)の処理。
// Discordは、呼び出しから3秒以内の応答を求める。そのため、ここでは署名と操作した人を確認して、すぐに「処理中」を返し、
// 実際の処理は、返した後(バックグラウンド)で行って、Discordの応答を後から書き換える(completeDeferred)。

const TYPE_PING = 1;
const TYPE_APPLICATION_COMMAND = 2;
const CALLBACK_PONG = 1;
const CALLBACK_MESSAGE = 4;
const CALLBACK_DEFERRED_MESSAGE = 5;

export { COMMAND_DEFINITIONS };

/** 後から行う処理(バックグラウンド関数へ渡す内容。Discordの呼び出しごとのトークンは15分だけ有効) */
export interface DeferredWork {
  appId: string;
  token: string;
  command: CommandName;
}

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
  data?: { name?: string };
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
  if (body.type !== TYPE_APPLICATION_COMMAND) return reply("この操作には対応していません。");

  // 操作を許可した本人(と、設定していれば、専用のサーバー)だけを受け付ける
  const userId = body.member?.user?.id ?? body.user?.id;
  if (!config.ownerUserId || userId !== config.ownerUserId) return reply("このコマンドは使えません。");
  if (config.guildId && body.guild_id !== config.guildId) return reply("このコマンドは使えません。");

  const name = body.data?.name;
  if (!isCommandName(name) || !body.token) return reply("このコマンドには対応していません。");
  const appId = config.appId ?? body.application_id;
  if (!appId) return reply("DISCORD_APP_ID が未設定です。");

  return {
    status: 200,
    body: { type: CALLBACK_DEFERRED_MESSAGE, data: { flags: FLAG_EPHEMERAL } },
    work: { appId, token: body.token, command: name },
  };
}

/** 「処理中」と返したコマンドを実行して、Discordの応答を実際の内容に書き換える。失敗したときは、その旨を書く。 */
export async function completeDeferred(work: DeferredWork): Promise<void> {
  let message: DiscordMessage;
  try {
    message = await runCommand(work.command);
  } catch (error) {
    console.error("[ops] Discordコマンドの実行に失敗しました:", error);
    message = { content: "コマンドの実行に失敗しました。しばらくしてから、もう一度お試しください。", flags: FLAG_EPHEMERAL };
  }
  await editInteractionResponse(work.appId, work.token, message);
}

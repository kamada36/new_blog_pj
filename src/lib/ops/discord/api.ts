import type { DiscordConfig } from "./config";
import type { DiscordMessage } from "./messages";

// DiscordのREST API(v10)の呼び出し。失敗は、Discordが返した理由つきの例外にする(画面や記録にそのまま出せる)。

const API = "https://discord.com/api/v10";
const USER_AGENT = "DiscordBot (blog-ops, 1.0)";

export class DiscordApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call(url: string, init: { method: string; body?: unknown; botToken?: string | null }): Promise<unknown> {
  const response = await fetch(url, {
    method: init.method,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      ...(init.botToken ? { Authorization: `Bot ${init.botToken}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = (data as { message?: string } | null)?.message ?? text.slice(0, 200) ?? "";
    throw new DiscordApiError(`Discord APIがエラーを返しました(HTTP ${response.status}: ${detail})`, response.status);
  }
  return data;
}

/** チャンネルへメッセージを投稿する。ボットのトークンと、そのチャンネルへの投稿権限が要る。 */
export async function postChannelMessage(config: DiscordConfig, channelId: string, message: DiscordMessage): Promise<{ id: string }> {
  if (!config.botToken) throw new DiscordApiError("DISCORD_BOT_TOKEN が未設定です。", 0);
  return (await call(`${API}/channels/${channelId}/messages`, { method: "POST", body: message, botToken: config.botToken })) as { id: string };
}

/** コマンドへの「処理中」の応答を、実際の内容に書き換える(呼び出しから15分以内)。トークンは呼び出しごとのもので、認証は不要。 */
export async function editInteractionResponse(appId: string, interactionToken: string, message: DiscordMessage): Promise<void> {
  await call(`${API}/webhooks/${appId}/${interactionToken}/messages/@original`, { method: "PATCH", body: message });
}

/** スラッシュコマンドを登録する(一括で置き換える)。サーバーIDがあればそのサーバーだけ(即時反映)、なければ全体(反映に時間がかかる)。 */
export async function registerCommands(config: DiscordConfig, commands: unknown[]): Promise<void> {
  if (!config.botToken || !config.appId) throw new DiscordApiError("DISCORD_APP_ID と DISCORD_BOT_TOKEN が必要です。", 0);
  const path = config.guildId ? `/applications/${config.appId}/guilds/${config.guildId}/commands` : `/applications/${config.appId}/commands`;
  await call(`${API}${path}`, { method: "PUT", body: commands, botToken: config.botToken });
}

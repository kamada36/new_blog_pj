// Discord連携の設定(環境変数)。値の前後の空白・引用符は取り除いて読む(Netlifyの画面に貼ると、引用符が値の一部になるため)。
//
//   DISCORD_APP_ID         アプリのID(Application ID)
//   DISCORD_PUBLIC_KEY     アプリの公開鍵(Public Key。スラッシュコマンドの署名の確認に使う)
//   DISCORD_BOT_TOKEN      ボットのトークン(チャンネルへ投稿するのに使う。秘密)
//   DISCORD_GUILD_ID       専用サーバーのID(あれば、コマンドの登録が即時に反映され、他のサーバーからの操作も拒否する)
//   DISCORD_OWNER_USER_ID  操作を許可する人のユーザーID(あなた)。この人以外のコマンドは断る
//   DISCORD_CHANNEL_REPORT 週次レポートを送るチャンネルのID
//   DISCORD_CHANNEL_ALERT  異常の通知を送るチャンネルのID(未設定ならレポートと同じチャンネル)
//   DISCORD_CHANNEL_APPROVAL 承認待ちの案(承認・却下のボタンつき)を送るチャンネルのID(未設定ならレポートと同じチャンネル)

export interface DiscordConfig {
  appId: string | null;
  publicKey: string | null;
  botToken: string | null;
  guildId: string | null;
  ownerUserId: string | null;
  reportChannel: string | null;
  alertChannel: string | null;
  approvalChannel: string | null;
}

type Env = Record<string, string | undefined>;

function clean(value: string | undefined): string | null {
  const cleaned = value?.replace(/[\s'"`‘’“”「」]/g, "") ?? "";
  return cleaned === "" ? null : cleaned;
}

export function readDiscordConfig(env: Env = process.env): DiscordConfig {
  const reportChannel = clean(env.DISCORD_CHANNEL_REPORT);
  return {
    appId: clean(env.DISCORD_APP_ID),
    publicKey: clean(env.DISCORD_PUBLIC_KEY),
    botToken: clean(env.DISCORD_BOT_TOKEN),
    guildId: clean(env.DISCORD_GUILD_ID),
    ownerUserId: clean(env.DISCORD_OWNER_USER_ID),
    reportChannel,
    alertChannel: clean(env.DISCORD_CHANNEL_ALERT) ?? reportChannel,
    approvalChannel: clean(env.DISCORD_CHANNEL_APPROVAL) ?? reportChannel,
  };
}

/** 画面に出す、設定の状態(値そのものは出さない)。 */
export function describeDiscordConfig(config: DiscordConfig) {
  return {
    commands: Boolean(config.appId && config.publicKey && config.ownerUserId),
    posting: Boolean(config.botToken && config.reportChannel),
    missing: [
      ["DISCORD_APP_ID", config.appId],
      ["DISCORD_PUBLIC_KEY", config.publicKey],
      ["DISCORD_BOT_TOKEN", config.botToken],
      ["DISCORD_OWNER_USER_ID", config.ownerUserId],
      ["DISCORD_CHANNEL_REPORT", config.reportChannel],
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name as string),
  };
}

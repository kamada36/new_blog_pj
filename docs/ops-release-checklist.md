# 運用自動化 公開前チェックリスト(あなたの操作)

運用の自動化(段階1〜5)は、すべてブランチ `feature/ops-automation` にあり、**本番にはまだ反映されていません**。以下をまとめて行えば公開できます。

## A. 公開の前に(Claudeに任せられない設定)

1. **Discord**: [docs/discord-setup.md](discord-setup.md) の手順1〜7(アカウント・サーバー・チャンネル3つ・アプリとボット・招待・ID控え)。
2. **Netlifyの環境変数**を追加(値は上記手順で控えたもの)
   - `DISCORD_APP_ID` `DISCORD_PUBLIC_KEY` `DISCORD_BOT_TOKEN` `DISCORD_GUILD_ID` `DISCORD_OWNER_USER_ID`
   - `DISCORD_CHANNEL_REPORT` `DISCORD_CHANNEL_ALERT` `DISCORD_CHANNEL_APPROVAL`
   - `SNS_QUEUE_TOKEN`(GASとサイトの合言葉。自分で決めた長い文字列)
   - `GEMINI_API_KEY`(既にあれば不要)
   - 任意: `OPS_OPTIMIZE_MODEL` / `OPS_ASSISTANT_MODEL`
3. **Instagram**: アプリに `instagram_manage_insights` 権限を追加し、トークンを作り直して管理画面で再連携([docs/instagram-setup.md](instagram-setup.md))。
4. **Threads**: `threads_manage_insights` 権限を追加。**X**: 数字の取得には有料のAPI枠が必要な場合があります(無理なら、Xの反応は取れないだけで他は動きます)。
5. **GAS**(スプレッドシート): コードを差し替え → 「サイト連携の設定」(netlify.app のURLと `SNS_QUEUE_TOKEN`)→「サイト連携の自動実行を設定」([docs/sns-sync-setup.md](sns-sync-setup.md))。

## B. 公開(Claudeに指示する)

6. 「**本番に公開して**」と、Claudeに伝える。Claudeが次を行います。
   - 本番(Supabase)にマイグレーション4つを適用: `20261212000000_add_ops_metrics` / `20261213000000_add_ops_settings_notifications` / `20261214000000_add_ops_social_metrics` / `20261215000000_add_ops_optimize`
   - `main` へマージして反映

## C. 公開の後

7. Discordの Developer Portal の「Interactions Endpoint URL」に `https://new-resicafe.netlify.app/api/discord/interactions/` を保存。
8. 管理画面「運用」で「スラッシュコマンドを登録する」→「テストメッセージを送る」→ Discordで `/status`。
9. 翌朝、「取り込みの履歴」に「自動」の行が出ているか確認。
10. **最適化は約2週間シャドーモードのまま**にして、「運用」ページの案を眺める。納得できたら `/mode approval`(または管理画面のチャット)で承認制へ、慣れたら `auto` へ。

## 未確認(実機でしか確かめられない点)

- 本物のAI(Gemini)が返す案・チャットの回答の質
- Discordの実際のコマンド登録・ボタン・Netlifyのバックグラウンド実行
- Instagram・Threads・XのインサイトAPI、Apps Script上のGAS
- 管理画面のボタンをブラウザで押したときの動き

# 運用の自動化(段階1): Search Console・GA4の日次取り込み

管理画面の「運用」(`/admin/ops`)で、Search ConsoleとGA4の数字を毎日DBへ取り込み、直近28日を、その前の28日と比べて見せます。
以降の段階(週次レポートのDiscord通知、自動の最適化など)の土台になるデータです。この段階では、**サイトの記事やSNS投稿を自動で書き換えることはありません**(読み取りと保存だけ)。

## 仕組み

- Netlifyの定期実行(`ops-tick-scheduled`)が、日本時間の午前8時に1日1回、取り込みを始めます。重い処理は、バックグラウンド関数(`ops-run-background`、最大15分)が行います。
- 毎回、直近7日分を取り直して上書きします(Search Consoleの数字は2〜3日かけて確定するため)。失敗した日があっても、次の日の実行で補われます。
- 画面の「直近7日 / 28日 / 過去90日を取り込む」ボタンで、すぐに取り込むこともできます。初回は「過去90日」を押してください。
- 保存先は、日付×ページの数字(`OpsMetricDaily`)、日付×ページ×検索クエリ(`OpsQueryDaily`)、日付×ページ×流入元(`OpsTrafficDaily`)、実行の記録(`OpsRun`)です。
- 日付は、各APIが返した日付のままです(Search Consoleは米国太平洋時間、GA4はプロパティのタイムゾーン)。
- GA4の「ユーザー数」は、同じ日のURL違い(`?utm_source=...` 付きなど)を足し合わせているため、目安の値です。

## 設定(あなたの操作)

### 1. Search Console

リライト機能のSearch Console連携(`GSC_SERVICE_ACCOUNT_JSON`、`GSC_SITE_URL`)が設定済みなら、追加の作業はありません。

### 2. GA4

1. **サービスアカウントをGA4に追加する**(Search Consoleに追加したのと同じメールアドレス)
   - GA4の左下「管理」→「プロパティ」列の「プロパティのアクセス管理」→ 右上の「+」→「ユーザーを追加」
   - メールアドレスにサービスアカウントのメール(`xxx@xxx.iam.gserviceaccount.com`)を入力し、役割は「閲覧者」にして追加します(通知メールの送信は不要)。
2. **Google Analytics Data API を有効にする**
   - サービスアカウントを作ったGoogle Cloudのプロジェクトで、「APIとサービス」→「ライブラリ」→「Google Analytics Data API」を開き、「有効にする」を押します。
3. **プロパティIDを調べる**
   - GA4の「管理」→「プロパティ」列の「プロパティの詳細」に出る、数字だけのID(例: `123456789`)。測定ID(`G-...`)とは別のものです。
4. **環境変数を設定する**
   - Netlifyの環境変数に `GA4_PROPERTY_ID` を追加します(ローカルで試すなら `.env` にも)。値は数字だけ(`properties/123456789` の形でも可)。
   - 設定後は、Netlifyで再デプロイすると反映されます。

### 3. 最初の取り込み

`/admin/ops` を開き、「過去90日を取り込む(初回)」を押します。「取り込みの履歴」に「完了」が出て、上の数字が表示されれば成功です。
「Search Console」「GA4」の欄に、取得できなかった理由(権限不足・API未有効など)が表示されます。

## 本番へ出すとき

- 新しいテーブルを追加するため、**マイグレーション `20261212000000_add_ops_metrics`・`20261213000000_add_ops_settings_notifications`・`20261214000000_add_ops_social_metrics`・`20261215000000_add_ops_optimize` を本番(Supabase)に適用してから** `main` を反映します(Netlifyはマイグレーションを実行しません)。
- 定期実行は、本番(公開中)のデプロイでだけ動きます。ブランチのデプロイでは動きません。
- 定期実行の関数は、バックグラウンド関数を呼ぶ先に、Netlifyが渡す `DEPLOY_URL`(なければ `URL`)を使います。本番で初めて動かすときは、翌朝の「取り込みの履歴」に「自動」の行が出るかを確認してください。

## Discord通知(段階2)

取り込みが終わると、週1回の週次レポート・取り込みの失敗・データ更新の停止がDiscordへ届き、スラッシュコマンド(`/status` `/report` `/pause` `/resume` `/help`)も使えます。設定は [docs/discord-setup.md](discord-setup.md) を参照してください。Discordを設定しなければ、通知は何も送られず、取り込みは今までどおり動きます。

## SNSの反応(段階3)

- **Instagram**: 取り込みのたびに、投稿から30日以内のカルーセルの数字(いいね・コメント・閲覧・リーチ・保存・シェア)とフォロワー数を、サイトが直接取得します。閲覧・リーチ・保存・シェアには、インサイトの権限が必要です([docs/instagram-setup.md](instagram-setup.md))。権限が無くても、いいね・コメント・フォロワー数は取れ、足りない旨が「運用」ページに出ます。
- **X・Threads**: スプレッドシートのGASが、投稿結果をサイトへ送ります。設定は [docs/sns-sync-setup.md](sns-sync-setup.md) を参照してください(同じ設定で、サイトの投稿予定をシートへ自動で取り込むこともできます)。
- 「運用」ページの「SNSの反応」と、Discordの週次レポートの「SNSの反応」に、プラットフォームごとの投稿数・閲覧・反応・フォロワーと、閲覧の多い投稿が載ります(リンクを載せた返信は、件数・合計に混ぜません)。

## タイトル・メタの最適化(段階4)

取り込みのあとに、検索結果でクリックされにくい記事のタイトル・メタディスクリプションの案をAIが作り、28日後に評価して、悪化していれば元に戻します。**初期値はシャドーモード(案を記録するだけで、記事は変えません)**です。仕組み・モード・評価の基準は [docs/ops-optimize.md](ops-optimize.md) を参照してください。

## 運用アシスタントと承認(段階5)

- 管理画面の「運用」ページの「💬 運用アシスタントに質問する」(`/admin/ops/chat/`)で、集めた数字について日本語で質問できます。AIは集計済みの数字だけを根拠に答えます。
- 答えに「この記事のタイトルを見直す」などの提案が付くことがあります。提案はカードで表示され、**「実行する」を押して確認するまで何も変わりません**(実行時にサーバー側でも再検証します)。実行できるのは、案の作成・案の承認/却下/取り消し・モード変更・週の上限変更・一時停止/再開です。
- Discordでは `/ask`(質問のみ)・`/mode`・承認ボタンが使えます([docs/discord-setup.md](discord-setup.md))。
- 使うモデルは `OPS_ASSISTANT_MODEL`(なければ最適化と同じ `OPS_OPTIMIZE_MODEL`、さらになければ既定)で変えられます。

## SNS投稿案の週次の自動作成

毎週日曜の朝に、数週間先の投稿案を承認待ちで自動作成します(承認は人が行います)。仕組み・設定は [docs/sns-weekly.md](sns-weekly.md) を参照してください。

Instagram投稿案も、毎週日曜の朝に、台本と予定日まで自動作成します(画像づくりと承認は人が行います)。[docs/instagram-weekly.md](instagram-weekly.md) を参照してください。

表示回数を増やすための改善プラン(本文の追記・内部リンクの案。記事は変えません)も、取り込みのあとに作ります。[docs/ops-growth.md](ops-growth.md) を参照してください。

## 動作確認(開発者向け)

Googleの代わりに偽の応答を使い、DBへの保存・再取り込み・片方だけ失敗したときの扱い・ページ送り・1日1回の起動制御を確かめるスクリプトがあります。**使い捨てのローカルDBでだけ**実行してください(localhost以外のDBなら実行を拒否します)。

```bash
npx prisma dev --name opstest --detach          # 表示される postgres:// のURLを控える
DIRECT_URL=<URL> DATABASE_URL=<URL> npx prisma migrate deploy
DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-ops-collect.ts
DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-ops-discord.ts   # Discord連携(署名・コマンド・通知の重複防止など)
DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-ops-social.ts    # Instagramのインサイト・/api/sns-metrics・SNS集計
DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-ops-optimize.ts   # タイトル・メタの最適化(候補・案・評価・自動の取り消し)
DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-sns-weekly.ts       # SNS投稿案の週次の自動作成
DATABASE_URL=<URL> DIRECT_URL=<URL> npx tsx --conditions=react-server scripts/verify-instagram-weekly.ts  # Instagram投稿案の週次の自動作成
DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-ops-assistant.ts   # 運用アシスタント(質問・提案の検証・実行・承認ボタン)
node scripts/verify-gas-site-sync.mjs                                                 # GASのサイト連携(DB不要)
```

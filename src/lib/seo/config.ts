// SEOデータ連携リライトの設定。キーワードの除外語・掛け合わせ語・待機時間・取得件数の上限など、
// 運用で調整したい値はすべてここに集める(コードを触らずに、この配列・数値だけを書き換えればよい)。

/** サジェスト取得の「プリセット」。管理画面は lite(関数の実行時間とIPブロックを避ける)、CLIは full が既定。 */
export type SeoPreset = "lite" | "full";

export interface SuggestPresetConfig {
  /** 50音(あ〜ん)の掛け合わせを行うか */
  useKana: boolean;
  /** 掛け合わせ語(modifiers)の先頭から何件使うか */
  modifierLimit: number;
  /** 2段階目(深掘り)に進む1段階目候補の最大数 */
  deepDiveLimit: number;
  /** 1回の実行で扱うキーワードの最大数 */
  maxKeywords: number;
}

export const SEO_CONFIG = {
  /** 手動指定を含め、1回の実行で扱うキーワードの絶対上限 */
  hardMaxKeywords: 5,

  keywords: {
    /**
     * 単独では検索クエリとして成立しない「抽象タグ」。
     * タグがこれだけのときは、記事タイトルの主要語句と組み合わせて検索クエリにする。
     */
    abstractTags: [
      "転職", "プログラミング", "体験談", "まとめ", "体験", "ブログ", "日記", "雑記", "初心者", "未経験",
      "IT", "仕事", "キャリア", "勉強", "学習", "おすすめ", "比較", "解説", "レビュー", "ランキング",
      "その他", "お知らせ", "情報", "ニュース", "ノウハウ", "考え方", "働き方", "人生", "お金", "副業",
    ],
    /** タイトルから主要語句を取るとき、および共起語の抽出で除外する語(ストップワード) */
    stopWords: [
      "方法", "やり方", "解説", "まとめ", "徹底", "完全", "ガイド", "紹介", "理由", "とは", "について", "必見",
      "場合", "こと", "もの", "ため", "それ", "これ", "あれ", "ここ", "そこ", "よう", "など", "とき", "ところ",
      "私", "僕", "自分", "筆者", "今回", "今日", "最近", "以下", "以上", "記事", "ブログ", "サイト", "ページ",
      "年版", "最新", "決定版", "保存版", "初心者向け", "選", "つ", "個", "ステップ", "パターン", "ポイント",
    ],
    /** タイトルの区切りとして扱う記号(セグメントに分けて、先頭のセグメントを主要語句の元にする) */
    titleSeparators: "｜|/／:：!！?？…〜~、。,，・―–—-",
    /** キーワード1件の最大文字数 */
    maxKeywordLength: 40,
  },

  suggest: {
    endpoint: "https://suggestqueries.google.com/complete/search",
    client: "firefox",
    hl: "ja",
    /** 50音(あ〜ん)。キーワードの後ろに半角スペースを挟んで1文字ずつ付けて取得する */
    kana: "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん".split(""),
    /** 転職特化の掛け合わせ語。先頭から modifierLimit 件を使う */
    modifiers: ["未経験", "30代", "年収", "資格", "おすすめ", "理由", "勉強法", "後悔", "40代", "向いてる人", "きつい", "やめとけ"],
    /** リクエスト間のランダム待機(ミリ秒)。IPブロックを避けるための下限・上限 */
    minWaitMs: 1500,
    maxWaitMs: 3000,
    /** 429/403のとき、指数バックオフで再試行する回数と、最初の待機(ミリ秒。2倍ずつ増える) */
    maxRetries: 3,
    backoffBaseMs: 8000,
    requestTimeoutMs: 10_000,
    /** 2段階目のサジェストがこの件数以上あれば「需要あり」とする */
    demandMinChildren: 2,
    /** 取得結果のキャッシュ有効日数(ローカル実行のときだけ。tmp/seo-cache/) */
    cacheDays: 7,
    presets: {
      lite: { useKana: false, modifierLimit: 6, deepDiveLimit: 6, maxKeywords: 2 },
      full: { useKana: true, modifierLimit: 12, deepDiveLimit: 15, maxKeywords: 3 },
    } satisfies Record<SeoPreset, SuggestPresetConfig>,
  },

  competitors: {
    /** 取得する競合ページの最大数 */
    maxUrls: 5,
    timeoutMs: 8000,
    /** 競合ページ間のランダム待機(ミリ秒) */
    minWaitMs: 500,
    maxWaitMs: 1200,
    /** 1ページから読むHTMLの最大文字数 */
    maxHtmlChars: 1_500_000,
    /** 1ページあたり保存する見出しの最大数 */
    maxHeadingsPerPage: 40,
    /** 共起語の最大数 */
    maxCooccurrence: 30,
  },

  gsc: {
    /** 取得する期間(日)。GSCのデータは2日ほど遅れるため、終了日は dataLagDays 日前にする */
    days: 90,
    dataLagDays: 3,
    rowLimit: 1000,
    /** 「惜しいクエリ」の順位の範囲 */
    positionMin: 5,
    positionMax: 20,
    /** 惜しいクエリとして拾う、表示回数の下限 */
    nearMissMinImpressions: 5,
    /** 「表示回数が多いのにCTRが低い」とみなす、表示回数の下限と、期待CTRに対する比率 */
    lowCtrMinImpressions: 30,
    lowCtrRatio: 0.6,
    /** 順位(1位〜10位)ごとの、期待されるCTRの目安。11位以降は lowCtrFarPosition を使う */
    expectedCtrByPosition: [0.3, 0.15, 0.1, 0.07, 0.05, 0.04, 0.03, 0.025, 0.02, 0.018],
    expectedCtrFarPosition: 0.01,
  },

  /** プロンプトに載せる件数の上限(トークンと費用を抑える) */
  prompt: {
    maxSuggestions: 40,
    maxCompetitorPages: 5,
    maxHeadingsPerCompetitor: 25,
    maxCooccurrence: 25,
    maxGscRows: 15,
  },
} as const;

export function getSuggestPreset(preset: SeoPreset): SuggestPresetConfig {
  return SEO_CONFIG.suggest.presets[preset];
}

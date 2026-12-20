// Netlifyの関数(AIジョブを動かすバックグラウンド関数・Instagramの定期投稿)を、依存ごと1つのファイルにまとめる。
// Next.jsのビルドの後に実行する(netlify.toml の build.command)。出力先は netlify/functions/(Git管理外)。
//
// 自前でまとめる理由:
//   - Prisma 7 のクライアント(WASMをbase64で内包)・AI SDK・このプロジェクトの lib を、そのまま同梱したい。
//   - lib の "server-only" は、通常のNodeで読み込むと例外を投げる。esbuild の conditions に react-server を
//     指定すると、空のモジュールに差し替わる(Next.js自身も、サーバー側ではそうしている)。
import { build } from "esbuild";
import { resolve } from "node:path";

const root = process.cwd();

await build({
  entryPoints: [
    resolve(root, "netlify/functions-src/ai-job-background.ts"),
    resolve(root, "netlify/functions-src/instagram-publish-scheduled.ts"),
    resolve(root, "netlify/functions-src/instagram-reel-auto-scheduled.ts"),
    resolve(root, "netlify/functions-src/instagram-reel-background.ts"),
    resolve(root, "netlify/functions-src/ops-run-background.ts"),
    resolve(root, "netlify/functions-src/ops-tick-scheduled.ts"),
    resolve(root, "netlify/functions-src/ops-discord-background.ts"),
  ],
  // 入力のファイル名のまま(ai-job-background.mjs / instagram-publish-scheduled.mjs)出力する
  outdir: resolve(root, "netlify/functions"),
  outbase: resolve(root, "netlify/functions-src"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  conditions: ["react-server"],
  alias: { "next/cache": resolve(root, "netlify/shims/next-cache.ts") },
  plugins: [
    {
      // Instagramのスライド画像・リールのシーン画像を描くコード(next/og・sharp など、重く、ネイティブの部品を使う)は、これらの関数では動かさない。
      // store.ts が必要なときだけ読み込む(import("./render")・import("./compose"))ので、関数の中へは取り込まず、外部のままにする(呼ばれることはない)。
      name: "external-instagram-render",
      setup(b) {
        b.onResolve({ filter: /^\.{1,2}\/(render|compose)$/ }, (args) => (args.importer.includes("instagram") ? { path: args.path, external: true } : undefined));
      },
    },
  ],
  // ESMの出力でも、CommonJS形式の依存(pg など)が require を使えるようにする
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: "info",
});

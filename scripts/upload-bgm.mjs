/**
 * リールのBGMの音源を、R2の instagram/bgm/ へアップロードする(サイトの管理画面「Instagramリール」の「BGMの音源」に出る)。
 * 接続先は、.env の R2_* (本番と同じバケット)。
 *
 *   npm run bgm:upload -- <音源のファイル または フォルダ> [...]      追加(同じ名前がすでにあれば、飛ばす)
 *   npm run bgm:upload -- --force <ファイル…>                          同じ名前でも、上書きする
 *   npm run bgm:upload -- --list                                      いまの音源の一覧
 *   npm run bgm:upload -- --delete <曲の名前(ファイル名)>              1曲を削除する
 *
 * 使える形式: mp3 / m4a / aac / wav / ogg / flac(1ファイル40MBまで)。ファイル名(拡張子を除く)が、曲の名前として、リールに記録される。
 * 環境変数 INSTAGRAM_BGM_PREFIX を付けると、置き場所(フォルダ)を変えられる(動作確認用)。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

try {
  process.loadEnvFile(resolve(process.cwd(), ".env"));
} catch {
  // .env が無くても、環境変数が設定されていれば動く
}

const EXTENSIONS = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac" };
const MAX_BYTES = 40 * 1024 * 1024;
const raw = process.env.INSTAGRAM_BGM_PREFIX?.trim();
const PREFIX = raw ? `${raw.replace(/^\/+|\/+$/g, "")}/` : "instagram/bgm/";

const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = process.env;
if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME) {
  console.error("R2の接続情報(.env の R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME)が見つかりません。");
  process.exit(1);
}
const client = new S3Client({ region: "auto", endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY } });

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const rest = args.filter((a) => !a.startsWith("--"));

async function list() {
  const items = [];
  let token;
  do {
    const res = await client.send(new ListObjectsV2Command({ Bucket: R2_BUCKET_NAME, Prefix: PREFIX, ContinuationToken: token }));
    for (const o of res.Contents ?? []) if (o.Key && o.Key !== PREFIX) items.push({ key: o.Key, size: o.Size ?? 0 });
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return items;
}

function printList(items) {
  if (items.length === 0) console.log(`(${PREFIX} に、音源はありません)`);
  for (const i of items) console.log(`  ${i.key.slice(PREFIX.length)}  ${(i.size / 1048576).toFixed(1)}MB`);
}

async function exists(key) {
  try {
    await client.send(new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
    return true;
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404) return false;
    throw error;
  }
}

function collect(path) {
  const stat = statSync(path);
  if (stat.isDirectory()) return readdirSync(path).flatMap((name) => collect(join(path, name)));
  return [path];
}

async function main() {
  if (flags.has("--list")) {
    console.log(`R2 ${PREFIX} の音源:`);
    printList(await list());
    return;
  }
  if (flags.has("--delete")) {
    if (rest.length === 0) throw new Error("削除する曲のファイル名を指定してください(--list で確認できます)。");
    for (const name of rest) {
      const key = `${PREFIX}${basename(name)}`;
      if (!(await exists(key))) {
        console.log(`  ${basename(name)}: ありません`);
        continue;
      }
      await client.send(new DeleteObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
      console.log(`  ${basename(name)}: 削除しました`);
    }
    return;
  }
  if (rest.length === 0) {
    console.log("使い方: npm run bgm:upload -- <音源のファイル または フォルダ>\n        npm run bgm:upload -- --list\n        npm run bgm:upload -- --delete <ファイル名>");
    process.exit(1);
  }

  const files = rest.flatMap((p) => collect(resolve(p)));
  let uploaded = 0;
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    const name = basename(file);
    if (!EXTENSIONS[ext]) {
      console.log(`  ${name}: 音源ではないため、飛ばしました`);
      continue;
    }
    const size = statSync(file).size;
    if (size > MAX_BYTES) {
      console.log(`  ${name}: ${(size / 1048576).toFixed(1)}MBで、40MBを超えるため、飛ばしました`);
      continue;
    }
    const key = `${PREFIX}${name}`;
    if (!flags.has("--force") && (await exists(key))) {
      console.log(`  ${name}: すでにあるため、飛ばしました(上書きするなら --force)`);
      continue;
    }
    await client.send(new PutObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key, Body: readFileSync(file), ContentType: EXTENSIONS[ext] }));
    console.log(`  ${name}: アップロードしました(${(size / 1048576).toFixed(1)}MB)`);
    uploaded++;
  }
  console.log(`\n${uploaded}曲を追加しました。いまの音源:`);
  printList(await list());
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

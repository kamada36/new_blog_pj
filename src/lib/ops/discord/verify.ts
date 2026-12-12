import { createPublicKey, verify } from "node:crypto";

// Discordが送ってくるスラッシュコマンド・ボタンの呼び出しの署名(Ed25519)を確認する。
// 署名は「X-Signature-Timestamp の値 + 本文」に対して付き、公開鍵(アプリの Public Key、16進)で確かめる。
// 確認できない呼び出しは、Discord以外からのものとして断る(Discordも、設定時に不正な署名の応答を試して確認する)。

/** Ed25519の公開鍵(32バイト)を、Node.jsが読めるSPKI形式(DER)にするための固定の前置き。 */
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
/** 古すぎる呼び出し(使い回しの疑い)を断る。時計のずれを見込んで、広めにとる */
const MAX_AGE_SECONDS = 10 * 60;

export function verifyDiscordSignature(params: {
  publicKeyHex: string;
  signatureHex: string | null;
  timestamp: string | null;
  rawBody: string;
  nowSeconds?: number;
}): boolean {
  const { publicKeyHex, signatureHex, timestamp, rawBody } = params;
  if (!signatureHex || !timestamp || !/^[0-9a-f]{64}$/i.test(publicKeyHex) || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  const sentAt = Number(timestamp);
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > MAX_AGE_SECONDS) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
    return verify(null, Buffer.from(timestamp + rawBody), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

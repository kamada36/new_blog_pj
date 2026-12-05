import "server-only";

// Instagram Graph API(「Instagram Login」方式。graph.instagram.com)の最小クライアント。
// Facebookページは要らない。必要な権限は instagram_business_basic と instagram_business_content_publish。
// 公式: https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/content-publishing

const HOST = "https://graph.instagram.com";
/** バージョンを指定しない場合、Metaアプリを作った時点の最新版が使われる。固定したいときだけ環境変数で指定する(例: v27.0)。 */
const VERSION = process.env.INSTAGRAM_API_VERSION?.trim();
const REQUEST_TIMEOUT_MS = 20_000;

export class InstagramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number
  ) {
    super(message);
    this.name = "InstagramApiError";
  }

  /** 少し待って再試行すれば直りそうな失敗(Meta側の一時的な不調・混雑・通信の失敗) */
  get transient(): boolean {
    return this.status === 0 || this.status >= 500 || this.code === 1 || this.code === 2 || this.code === 4 || this.code === 17 || this.code === 32;
  }

  /** アクセストークンが無効・期限切れ(連携し直しが必要) */
  get tokenInvalid(): boolean {
    return this.code === 190;
  }
}

type Params = Record<string, string | number | boolean | undefined>;

async function call<T>(method: "GET" | "POST", path: string, token: string, params: Params = {}): Promise<T> {
  const url = new URL(`${HOST}/${VERSION ? `${VERSION}/` : ""}${path.replace(/^\/+/, "")}`);
  const body = new URLSearchParams();
  const target = method === "GET" ? url.searchParams : body;
  for (const [key, value] of Object.entries(params)) if (value !== undefined) target.set(key, String(value));
  target.set("access_token", token);

  let res: Response;
  try {
    res = await fetch(url, { method, body: method === "POST" ? body : undefined, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store" });
  } catch (error) {
    throw new InstagramApiError(`Instagram APIに接続できませんでした(${error instanceof Error ? error.message : "通信エラー"})。`, 0);
  }

  const json = (await res.json().catch(() => null)) as (T & { error?: { message?: string; code?: number; error_subcode?: number; error_user_msg?: string } }) | null;
  if (!res.ok || json?.error) {
    const err = json?.error;
    const message = err?.error_user_msg || err?.message || `HTTP ${res.status}`;
    throw new InstagramApiError(`Instagram APIのエラー: ${message}`, res.status, err?.code, err?.error_subcode);
  }
  return json as T;
}

export interface InstagramAccount {
  /** 投稿などのAPIに使う、Instagramプロアカウントのユーザー ID */
  userId: string;
  username: string;
  accountType: string;
}

/** トークンの持ち主のアカウント情報。連携の確認に使う。 */
export async function fetchAccount(token: string): Promise<InstagramAccount> {
  const me = await call<{ id?: string; user_id?: string; username?: string; account_type?: string }>("GET", "me", token, {
    fields: "user_id,username,account_type",
  });
  const userId = me.user_id || me.id;
  if (!userId) throw new InstagramApiError("Instagramのアカウント情報を取得できませんでした。", 200);
  return { userId, username: me.username ?? "", accountType: me.account_type ?? "" };
}

/** 長期トークンを更新する。発行から24時間以上たち、期限が切れていないトークンだけが対象。新しいトークンは、さらに60日有効。 */
export async function refreshAccessToken(token: string): Promise<{ accessToken: string; expiresInSec: number }> {
  const url = new URL(`${HOST}/refresh_access_token`);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", token);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store" });
  } catch (error) {
    throw new InstagramApiError(`Instagram APIに接続できませんでした(${error instanceof Error ? error.message : "通信エラー"})。`, 0);
  }
  const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: { message?: string; code?: number } } | null;
  if (!res.ok || !json?.access_token) {
    throw new InstagramApiError(`トークンの更新に失敗しました: ${json?.error?.message ?? `HTTP ${res.status}`}`, res.status, json?.error?.code);
  }
  return { accessToken: json.access_token, expiresInSec: json.expires_in ?? 60 * 24 * 60 * 60 };
}

/** カルーセルの1枚ぶんの画像コンテナを作る。画像は、Instagramが取りに来られる公開URL(JPEG)であること。 */
export async function createCarouselChild(userId: string, token: string, imageUrl: string): Promise<string> {
  const res = await call<{ id: string }>("POST", `${userId}/media`, token, { image_url: imageUrl, is_carousel_item: true });
  return res.id;
}

/** 子の画像コンテナをまとめて、カルーセルのコンテナを作る。キャプションはここに付ける。 */
export async function createCarousel(userId: string, token: string, children: string[], caption: string): Promise<string> {
  const res = await call<{ id: string }>("POST", `${userId}/media`, token, { media_type: "CAROUSEL", children: children.join(","), caption });
  return res.id;
}

export type ContainerStatus = "FINISHED" | "IN_PROGRESS" | "ERROR" | "EXPIRED" | "PUBLISHED";

export async function fetchContainerStatus(containerId: string, token: string): Promise<ContainerStatus> {
  const res = await call<{ status_code?: ContainerStatus }>("GET", containerId, token, { fields: "status_code" });
  return res.status_code ?? "IN_PROGRESS";
}

/**
 * コンテナが投稿できる状態(FINISHED)になるまで待つ。画像のカルーセルは数秒で済む。
 * 時間内に終わらなければ false(呼び出し側は、次の機会に続きから再開する)。ERROR・EXPIRED は例外にする。
 */
export async function waitForContainer(containerId: string, token: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await fetchContainerStatus(containerId, token);
    if (status === "FINISHED") return true;
    if (status === "ERROR" || status === "EXPIRED") {
      throw new InstagramApiError(`Instagramが画像の処理に失敗しました(${status})。画像のURLが公開されているか、形式がJPEGかを確認してください。`, 200);
    }
    if (status === "PUBLISHED") return true;
    if (Date.now() + 2000 > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** コンテナを実際に投稿する。同じコンテナは2度投稿できないため、失敗後に同じ ID で再試行しても二重投稿にならない。 */
export async function publishContainer(userId: string, token: string, creationId: string): Promise<string> {
  const res = await call<{ id: string }>("POST", `${userId}/media_publish`, token, { creation_id: creationId });
  return res.id;
}

/** 投稿のURL。取れなければ null(投稿自体は成功している)。 */
export async function fetchPermalink(mediaId: string, token: string): Promise<string | null> {
  try {
    const res = await call<{ permalink?: string }>("GET", mediaId, token, { fields: "permalink" });
    return res.permalink ?? null;
  } catch {
    return null;
  }
}

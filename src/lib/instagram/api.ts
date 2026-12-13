import "server-only";

// Instagram API(「統合ログイン(Unified Login)」方式。graph.facebook.com)の最小クライアント。
// 新しいMetaアプリでは、この方式だけが使える。トークンは、アプリのダッシュボードで発行する「システムユーザーアクセストークン」
// (有効期限なしを選べる)。必要な権限は instagram_basic と instagram_content_publish。Facebookページは要らない。
// 公式: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started
//       https://developers.facebook.com/documentation/instagram-platform/content-publishing

const HOST = "https://graph.facebook.com";
/** 公式ドキュメントの例に合わせた版。変えたいときだけ環境変数で指定する(例: v28.0)。 */
const VERSION = process.env.INSTAGRAM_API_VERSION?.trim() || "v27.0";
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
  /** 投稿などのAPIに使う、Instagramプロアカウントの ID */
  userId: string;
  username: string;
}

/** トークンに紐づくInstagramアカウント。連携の確認に使う(複数あるときは、最初の1つ)。 */
export async function fetchAccount(token: string): Promise<InstagramAccount> {
  const res = await call<{ data?: { id?: string; username?: string }[] }>("GET", "me/assigned_instagram_accounts", token, { fields: "id,username" });
  const account = res.data?.find((a) => a.id);
  if (!account?.id) {
    throw new InstagramApiError("このトークンに紐づくInstagramアカウントが見つかりません。設定(ビジネスアセット)にInstagramアカウントを入れ、その設定でトークンを発行したか確認してください。", 200);
  }
  return { userId: account.id, username: account.username ?? "" };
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

/** 読み取り用のGET(メディア・アカウントの情報、インサイト)。運用の数字の取り込みで使う。 */
export async function graphGet<T>(path: string, token: string, params: Params = {}): Promise<T> {
  return call<T>("GET", path, token, params);
}

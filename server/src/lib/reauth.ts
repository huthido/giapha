import crypto from 'crypto';
import jwt from 'jsonwebtoken';

/**
 * Xác thực lại với Google/Facebook cho tài khoản không có mật khẩu, trước một thao tác nhạy cảm
 * của quản trị viên (xem confirmOwnIdentity trong lib/passwords).
 *
 * Đăng nhập lại bình thường KHÔNG đủ: trình duyệt còn phiên Google/Facebook thì nhà cung cấp cho
 * qua mà không hỏi gì, nên người ngồi vào máy bỏ quên cũng làm được. Luồng này đòi nhà cung cấp
 * tự xác nhận người dùng vừa đăng nhập:
 *  - Google: xin claim `auth_time` trong ID token và kiểm nó đủ mới. Đây là điều Google khẳng
 *    định, không phụ thuộc tham số đi qua trình duyệt. Google chỉ trả claim này khi ứng dụng đã
 *    bật "Session age claims" (Google Auth Platform → Settings → Advanced Settings; ứng dụng phải
 *    ở trạng thái In production và Verified).
 *  - Facebook: mở hộp thoại với `auth_type=reauthenticate` + `auth_nonce`, rồi hỏi lại Facebook
 *    nonce gắn với token nhận được. YẾU HƠN Google: tài liệu Facebook không nói nonce có được trả
 *    về khi người dùng chưa nhập lại mật khẩu hay không, và cả hai tham số đều đi qua trình duyệt.
 */

export type OAuthProvider = 'google' | 'facebook';

export const isOAuthProvider = (value: unknown): value is OAuthProvider =>
  value === 'google' || value === 'facebook';

/** Thời gian cho người dùng đi hết một vòng qua nhà cung cấp rồi quay về. */
export const REAUTH_START_TTL_MS = 5 * 60 * 1000;

/**
 * Lần đăng nhập với Google được coi là "vừa xong" trong khoảng này. Không đặt sát 0: Google không
 * có tham số được ghi trong tài liệu để ép hỏi lại mật khẩu, nên người dùng có thể phải tự đăng
 * xuất Google, đăng nhập lại rồi quay về bấm xác thực.
 */
export const REAUTH_MAX_AUTH_AGE_S = 5 * 60;

/** Đồng hồ máy chủ và nhà cung cấp được phép lệch nhau chừng này. */
const CLOCK_SKEW_S = 60;

export interface PendingReauth {
  userId: string;
  provider: OAuthProvider;
  /** Gia đình mà phiên xin xác thực lại đang mở: token cấp sau khi xác thực xong mở lại đúng gia đình đó. */
  familyId: string | null;
  expiresAt: number;
}

// Yêu cầu xác thực lại đang chờ, theo mã ngẫu nhiên gửi làm `state` (và `auth_nonce` của
// Facebook). Giữ trong bộ nhớ: máy chủ chạy một tiến trình, khởi động lại thì người dùng chỉ cần
// bấm lại. Mỗi người chỉ có một yêu cầu đang chờ nên bảng không lớn hơn số tài khoản.
const pending = new Map<string, PendingReauth>();

/** Ghi nhận một yêu cầu xác thực lại và trả về mã của nó. Yêu cầu cũ của cùng người bị bỏ. */
export function startReauth(userId: string, provider: OAuthProvider, familyId: string | null, now = Date.now()): string {
  for (const [key, entry] of pending) {
    if (entry.userId === userId || entry.expiresAt <= now) pending.delete(key);
  }
  const nonce = crypto.randomBytes(24).toString('hex'); // chỉ chữ và số: Facebook đòi vậy
  pending.set(nonce, { userId, provider, familyId, expiresAt: now + REAUTH_START_TTL_MS });
  return nonce;
}

/** Yêu cầu đang chờ ứng với mã này, hoặc null nếu không có / đã hết hạn. Không tiêu thụ mã. */
export function peekReauth(nonce: unknown, now = Date.now()): PendingReauth | null {
  if (typeof nonce !== 'string') return null;
  const entry = pending.get(nonce);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    pending.delete(nonce);
    return null;
  }
  return entry;
}

/** Như peekReauth nhưng tiêu thụ mã: mỗi mã chỉ đổi được một lần. */
export function takeReauth(nonce: unknown, now = Date.now()): PendingReauth | null {
  const entry = peekReauth(nonce, now);
  if (entry) pending.delete(nonce as string);
  return entry;
}

/**
 * Nhà cung cấp nói gì về việc người dùng vừa đăng nhập:
 *  - `fresh`: có bằng chứng là vừa đăng nhập
 *  - `stale`: có bằng chứng là KHÔNG vừa đăng nhập (hoặc bằng chứng không khớp)
 *  - `unknown`: nhà cung cấp không đưa bằng chứng nào
 */
export type Freshness = 'fresh' | 'stale' | 'unknown';

/**
 * Đọc `auth_time` từ ID token của Google. Token này nhận trực tiếp từ máy chủ Google qua HTTPS
 * lúc đổi mã lấy token, nên không cần kiểm chữ ký (theo tài liệu OpenID Connect của Google).
 * KHÔNG dùng hàm này cho ID token đến từ trình duyệt.
 */
export function googleFreshness(idToken: unknown, nowS = Date.now() / 1000): Freshness {
  if (typeof idToken !== 'string' || !idToken) return 'unknown';
  const payload = jwt.decode(idToken);
  if (payload === null || typeof payload !== 'object') return 'unknown';
  const authTime = (payload as { auth_time?: unknown }).auth_time;
  if (typeof authTime !== 'number' || !Number.isFinite(authTime)) return 'unknown';
  const age = nowS - authTime;
  return age >= -CLOCK_SKEW_S && age <= REAUTH_MAX_AUTH_AGE_S ? 'fresh' : 'stale';
}

const FACEBOOK_TOKEN_INFO_URL = 'https://graph.facebook.com/oauth/access_token_info';

/**
 * Hỏi Facebook nonce gắn với token vừa nhận, so với nonce mình đã gửi theo hộp thoại đăng nhập.
 * Ném lỗi nếu không hỏi được Facebook (mạng, quá giờ, Facebook trả lỗi): đó là sự cố, không phải
 * câu trả lời "chưa xác thực lại".
 */
export async function facebookFreshness(
  accessToken: string, appId: string, appSecret: string, expectedNonce: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Freshness> {
  const url = new URL(FACEBOOK_TOKEN_INFO_URL);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('access_token', accessToken);
  // Ứng dụng bật "Require App Secret" thì mọi lệnh gọi Graph phải kèm bằng chứng này; không bật thì thừa vô hại
  url.searchParams.set('appsecret_proof', crypto.createHmac('sha256', appSecret).update(accessToken).digest('hex'));
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) {
    // Lý do Facebook đưa ra (sai appsecret_proof, sai client_id, bị giới hạn gọi…) nằm trong thân
    // phản hồi; không có nó người vận hành không biết phải sửa gì. Không ghi URL: có token trong đó.
    const failure: unknown = await res.json().catch(() => null);
    const detail = typeof failure === 'object' && failure !== null
      ? (failure as { error?: { code?: unknown; type?: unknown; message?: unknown } }).error
      : undefined;
    const reason = detail && typeof detail.message === 'string'
      ? `: ${detail.message} (loại ${String(detail.type)}, mã ${String(detail.code)})`
      : '';
    throw new Error(`Facebook trả mã ${res.status} khi hỏi thông tin token${reason}`);
  }
  const body: unknown = await res.json();
  const nonce = typeof body === 'object' && body !== null ? (body as { auth_nonce?: unknown }).auth_nonce : undefined;
  if (typeof nonce !== 'string' || !nonce) return 'unknown';
  const a = Buffer.from(nonce);
  const b = Buffer.from(expectedNonce);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? 'fresh' : 'stale';
}

export type ReauthFailure =
  | 'reauth_expired'        // mã không còn (quá 5 phút, đã dùng, máy chủ vừa khởi động lại)
  | 'reauth_wrong_account'  // xác thực bằng một tài khoản Google/Facebook khác
  | 'reauth_not_fresh'      // nhà cung cấp cho biết người dùng không vừa đăng nhập
  | 'reauth_unverifiable'   // nhà cung cấp không đưa bằng chứng, máy chủ đang ở chế độ chặt
  | 'reauth_failed';        // người dùng huỷ, hoặc lỗi khác

/**
 * Quyết định từ câu trả lời của nhà cung cấp. `strict` (mặc định ở config) từ chối khi không có
 * bằng chứng; tắt đi thì chấp nhận một vòng đăng nhập lại không có bằng chứng — tức quay về mức
 * bảo vệ cũ, người ngồi vào máy còn phiên Google/Facebook vượt qua được.
 */
export function reauthVerdict(freshness: Freshness, strict: boolean): ReauthFailure | null {
  if (freshness === 'fresh') return null;
  if (freshness === 'stale') return 'reauth_not_fresh';
  return strict ? 'reauth_unverifiable' : null;
}

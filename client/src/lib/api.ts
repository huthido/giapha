const BASE = '/api';

function getToken(): string | null {
  return localStorage.getItem('giapha_token');
}

/** Phát trên `window` khi server báo phiên đăng nhập không còn hiệu lực; AuthContext nghe để đăng xuất. */
export const SESSION_EXPIRED_EVENT = 'giapha:session-expired';

/**
 * Phát trên `window` khi server từ chối vì phiên này không mở gia đình nào (tài khoản chưa có gia
 * đình, hoặc vừa bị gỡ khỏi gia đình đang mở); AuthContext nghe để hỏi lại phiên, rồi các route
 * đưa người dùng về trang "Gia đình của tôi".
 */
export const FAMILY_REQUIRED_EVENT = 'giapha:family-required';

const hasField = (body: unknown, key: string, value?: string): boolean =>
  typeof body === 'object' && body !== null && key in body
  && (value === undefined || (body as Record<string, unknown>)[key] === value);

/**
 * Câu báo lỗi khi phản hồi không phải JSON có trường `error`: server sập, proxy trả trang
 * lỗi HTML, tệp vượt giới hạn của proxy… (HTTP/2 không có dòng trạng thái để hiển thị).
 */
function httpErrorMessage(status: number): string {
  if (status === 413) return 'Tệp tải lên quá lớn';
  if (status === 429) return 'Bạn thao tác quá nhanh, hãy thử lại sau ít phút';
  if (status >= 502 && status <= 504) return 'Máy chủ đang không phản hồi, hãy thử lại sau';
  if (status >= 500) return `Máy chủ gặp lỗi (mã ${status})`;
  return `Yêu cầu không thành công (mã ${status})`;
}

/**
 * Server đã trả lời nhưng từ chối (mã 4xx/5xx). Mang theo mã trạng thái để nơi gọi phân biệt
 * "yêu cầu này sai" (4xx) với "máy chủ đang hỏng" (5xx). Lỗi không tới được server hoặc bị huỷ vì
 * quá giờ KHÔNG phải ApiError.
 */
export class ApiError extends Error {
  readonly status: number;
  /** Trường `code` của phản hồi lỗi, nếu server có gửi (vd. `own_password_required`). */
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * `tokenOverride`: gọi bằng một token CHƯA lưu (xem api.getAs). Khi đó token đang lưu không bị
 * đụng tới: server có từ chối token này thì phiên hiện tại cũng không bị đăng xuất, vì bước xử lý
 * `session_expired` bên dưới chỉ áp dụng khi token vừa gửi chính là token đang lưu.
 */
async function request<T>(path: string, options: RequestInit = {}, tokenOverride?: string): Promise<T> {
  const token = tokenOverride ?? getToken();
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (!(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...options, headers });
  } catch (err) {
    // fetch chỉ ném khi không tới được server (mất mạng, DNS, CORS); thông báo gốc là
    // "Failed to fetch" bằng tiếng Anh. Yêu cầu bị huỷ chủ động thì giữ nguyên lỗi.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    console.error(`[api] Không kết nối được máy chủ (${options.method ?? 'GET'} ${path})`, err);
    throw new Error('Không kết nối được máy chủ, hãy kiểm tra mạng', { cause: err });
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const message = typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
      ? body.error
      : '';
    // Token bị thu hồi (mật khẩu đã đổi ở nơi khác) hoặc hết hạn: đưa người dùng về trang đăng nhập.
    // Chỉ khi token đang lưu vẫn là token vừa gửi — yêu cầu gửi trước lúc đổi mật khẩu trả về sau
    // khi đã có token mới thì không được đăng xuất phiên vừa đổi.
    if (res.status === 401 && token && hasField(body, 'code', 'session_expired') && getToken() === token) {
      localStorage.removeItem('giapha_token');
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    if (res.status === 403 && token && hasField(body, 'code', 'family_required') && getToken() === token) {
      window.dispatchEvent(new Event(FAMILY_REQUIRED_EVENT));
    }
    const code = typeof body === 'object' && body !== null && 'code' in body && typeof body.code === 'string'
      ? body.code
      : undefined;
    throw new ApiError(message || httpErrorMessage(res.status), res.status, code);
  }
  try {
    return await res.json() as T;
  } catch (err) {
    // Server đã nhận và trả lời thành công nhưng thân phản hồi không đọc được: mạng rớt giữa
    // chừng, hoặc proxy/cổng wifi trả trang HTML. Thao tác có thể đã được thực hiện, nên
    // nhắc người dùng tải lại để xem thay vì bấm lại.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    console.error(`[api] Không đọc được phản hồi (${options.method ?? 'GET'} ${path}, mã ${res.status})`, err);
    throw new Error('Không đọc được phản hồi từ máy chủ, hãy tải lại trang để kiểm tra', { cause: err });
  }
}

/**
 * Tín hiệu huỷ sau `ms` mili giây, cho các lần gọi mà người dùng đang đứng chờ ở màn hình tải
 * (yêu cầu treo thì phải thành lỗi để có lối ra). Yêu cầu bị huỷ ném DOMException tên 'AbortError'.
 * Gọi `cancel()` khi yêu cầu đã xong. Không dùng AbortSignal.timeout vì Safari cũ chưa có.
 */
export function timeoutSignal(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

/** Yêu cầu bị huỷ vì quá giới hạn chờ của `timeoutSignal`. */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/**
 * Giới hạn chờ cho các danh sách có nút "Thử lại" tự khoá trong lúc chạy: không có giới hạn thì
 * một yêu cầu treo giữ nút khoá mãi, người dùng chỉ còn cách tải lại trang.
 */
export const LIST_LOAD_TIMEOUT_MS = 15_000;

/** Giới hạn chờ /auth/me lúc đang xác định ai đăng nhập. */
export const SESSION_LOAD_TIMEOUT_MS = 15_000;

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>(path, signal ? { signal } : undefined),
  /** GET bằng một token chưa lưu, để kiểm token đó trước khi cho nó thay phiên đang dùng. */
  getAs: <T>(path: string, token: string, signal?: AbortSignal) =>
    request<T>(path, signal ? { signal } : undefined, token),
  post: <T>(path: string, body?: object, signal?: AbortSignal) =>
    request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined, signal }),
  put: <T>(path: string, body?: object) =>
    request<T>(path, { method: 'PUT', body: body ? JSON.stringify(body) : undefined }),
  delete: <T>(path: string, body?: object) =>
    request<T>(path, { method: 'DELETE', body: body ? JSON.stringify(body) : undefined }),
  upload: <T>(path: string, formData: FormData) =>
    request<T>(path, { method: 'POST', body: formData }),
};

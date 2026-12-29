const BASE = '/api';

function getToken(): string | null {
  return localStorage.getItem('giapha_token');
}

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

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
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
    throw new Error(message || httpErrorMessage(res.status));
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

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: object) =>
    request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined }),
  put: <T>(path: string, body?: object) =>
    request<T>(path, { method: 'PUT', body: body ? JSON.stringify(body) : undefined }),
  delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload: <T>(path: string, formData: FormData) =>
    request<T>(path, { method: 'POST', body: formData }),
};

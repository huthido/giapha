import { api } from './api';

/**
 * Xác thực lại với Google/Facebook: quản trị viên không có mật khẩu phải làm bước này trước một
 * thao tác nhạy cảm (đặt lại mật khẩu người khác, cấp quyền admin, xoá tài khoản). Máy chủ mới là
 * bên quyết định; phần ở đây chỉ để hiện đúng lời nhắc và nút bấm.
 */

export type OAuthProvider = 'google' | 'facebook';

export const PROVIDER_NAME: Record<OAuthProvider, string> = { google: 'Google', facebook: 'Facebook' };

/** Phải khớp REAUTH_WINDOW_S ở máy chủ (lib/passwords). */
export const REAUTH_WINDOW_MS = 10 * 60 * 1000;

/**
 * Thời điểm (ms) dấu xác thực lại trong token hết hiệu lực; null nếu token không mang dấu hoặc
 * không đọc được. Tính theo đồng hồ máy người dùng nên chỉ dùng để hiển thị.
 */
export function reauthExpiresAt(token: string | null): number | null {
  if (!token) return null;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { ra?: unknown };
    return typeof payload.ra === 'number' ? payload.ra * 1000 + REAUTH_WINDOW_MS : null;
  } catch {
    return null; // token không đúng dạng: coi như chưa xác thực lại, máy chủ sẽ là bên quyết định
  }
}

/** Các trang có thao tác đòi xác thực lại; xác thực xong người dùng được đưa về đúng trang đã bấm. */
const REAUTH_PAGES = ['/admin', '/server-admin'] as const;
const RETURN_KEY = 'giapha_reauth_return';

/** Xin máy chủ một lượt xác thực lại rồi chuyển cả trang sang nhà cung cấp. Ném lỗi nếu máy chủ từ chối. */
export async function beginReauth(provider: OAuthProvider): Promise<void> {
  const { url } = await api.post<{ url: string }>('/auth/reauth/start', { provider });
  // sessionStorage: chỉ của tab này và còn nguyên khi tab đi sang nhà cung cấp rồi quay về
  sessionStorage.setItem(RETURN_KEY, window.location.pathname);
  window.location.assign(url);
}

/**
 * Trang để quay về sau khi xác thực lại (lấy ra là xoá). Chỉ nhận đúng các trang trong
 * REAUTH_PAGES, không đi theo một đường dẫn bất kỳ nằm trong bộ nhớ trình duyệt.
 */
export function takeReauthReturn(): string {
  const saved = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  return REAUTH_PAGES.find(page => page === saved) ?? '/admin';
}

/** Câu báo cho mã lỗi máy chủ gửi về trang /auth/callback khi xác thực lại không thành. */
export function reauthErrorMessage(code: string): string {
  switch (code) {
    case 'reauth_expired':
      return 'Lượt xác thực lại đã hết hạn, hãy bấm xác thực lại lần nữa';
    case 'reauth_wrong_account':
      return 'Bạn vừa chọn một tài khoản Google/Facebook khác với tài khoản đang đăng nhập ở đây';
    case 'reauth_not_fresh':
      return 'Google/Facebook chưa hỏi lại mật khẩu của bạn. Hãy đăng xuất khỏi Google/Facebook, '
        + 'đăng nhập lại, rồi bấm xác thực lại trong vòng 5 phút';
    case 'reauth_unverifiable':
      return 'Google/Facebook không xác nhận được bạn vừa đăng nhập nên máy chủ từ chối. '
        + 'Người quản lý máy chủ cần bật tính năng này cho ứng dụng (xem nhật ký máy chủ)';
    default:
      return 'Xác thực lại không thành công, hãy thử lại';
  }
}

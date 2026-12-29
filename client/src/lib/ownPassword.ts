import { ApiError } from './api';

/**
 * Server từ chối nhận lời mời / tạo gia đình với mã này khi mật khẩu của tài khoản từng do người
 * khác đặt hộ (quản trị viên đặt lại, người tạo hồ sơ đặt): người đó biết mật khẩu, nên tài khoản
 * phải đặt mật khẩu mới ngay trong bước vào gia đình khác — gửi lại yêu cầu kèm `current_password`
 * và `new_password`. Tài khoản như vậy bị hỏi ở MỌI lần vào / tạo gia đình, không chỉ lần đầu.
 * Khớp OWN_PASSWORD_REQUIRED ở server/src/lib/passwords.ts.
 */
export const OWN_PASSWORD_REQUIRED = 'own_password_required';

/** Khớp newPasswordError của server. */
export const OWN_PASSWORD_MIN_LENGTH = 8;
/** Độ dài tối thiểu của mật khẩu khi đăng ký; phải khớp POST /auth/register ở máy chủ. */
export const REGISTER_PASSWORD_MIN_LENGTH = 8;

export const needsOwnPassword = (err: unknown): boolean =>
  err instanceof ApiError && err.code === OWN_PASSWORD_REQUIRED;

/** `location.state` gửi cho trang lời mời khi đã biết trước là phải đặt mật khẩu mới. */
export interface OwnPasswordState { ownPasswordRequired?: boolean }

/** Hai ô người dùng nhập khi bị đòi: mật khẩu hiện tại và mật khẩu mới. */
export interface OwnPasswordInput { current: string; next: string }

export const EMPTY_OWN_PASSWORD: OwnPasswordInput = { current: '', next: '' };

/** Đã nhập đủ để gửi chưa (server kiểm lại tất cả). */
export const ownPasswordReady = (input: OwnPasswordInput): boolean =>
  !!input.current && input.next.length >= OWN_PASSWORD_MIN_LENGTH;

/** Thân yêu cầu gửi kèm khi server đã đòi đặt mật khẩu mới. */
export const ownPasswordBody = (input: OwnPasswordInput): { current_password: string; new_password: string } =>
  ({ current_password: input.current, new_password: input.next });

// ── Đã gửi mật khẩu mới nhưng không nhận được phản hồi ───────────────────────────────────────
// Mất mạng, quá giờ hay 5xx sau khi gửi: server có thể đã đổi mật khẩu và thu hồi phiên này. Sau
// đó người dùng về màn hình đăng nhập (bị đưa về vì phiên hết hiệu lực, hoặc tự đăng xuất), nơi họ
// dễ gõ mật khẩu cũ mà không hiểu vì sao sai. Ghi lại TÀI KHOẢN nào đang ở tình trạng đó (không lưu
// mật khẩu) để màn hình đăng nhập nhắc; toast tự tắt sau vài giây nên không đủ.
//
// Lời nhắc nêu rõ tài khoản, nên người khác đăng nhập trên cùng tab không nhầm là của mình. Nó chỉ
// được bỏ khi đã RÕ kết quả cho đúng tài khoản đó: tài khoản đó đăng nhập được, hoặc phiên của nó
// vừa được server trả lời là còn sống. Tự đăng xuất không làm rõ được gì nên không bỏ.

const MAYBE_CHANGED_KEY = 'giapha_password_maybe_changed';

/** sessionStorage: chỉ của tab này, mất khi đóng tab. `email`: tài khoản vừa gửi mật khẩu mới. */
export function rememberPasswordMaybeChanged(email: string | null | undefined): void {
  sessionStorage.setItem(MAYBE_CHANGED_KEY, email ?? '');
}

/** Lời nhắc cho màn hình đăng nhập, hoặc null khi không có tài khoản nào đang chưa rõ kết quả. */
export function passwordMaybeChangedNotice(): string | null {
  const email = sessionStorage.getItem(MAYBE_CHANGED_KEY);
  if (email === null) return null;
  const account = email ? `Tài khoản ${email}` : 'Tài khoản dùng trên trình duyệt này';
  return `${account} vừa đặt mật khẩu mới khi vào hoặc tạo một gia đình, nhưng máy chủ chưa kịp trả lời nên chưa rõ mật khẩu đã được đổi hay chưa. `
    + 'Hãy thử đăng nhập bằng mật khẩu mới vừa đặt; nếu không được thì dùng mật khẩu cũ.';
}

/**
 * Gọi khi đã rõ kết quả cho tài khoản `email`: nó vừa đăng nhập được, hoặc phiên của nó vừa được
 * server trả lời. Lời nhắc của MỘT TÀI KHOẢN KHÁC thì để nguyên.
 */
export function forgetPasswordMaybeChanged(email: string | null | undefined): void {
  const noted = sessionStorage.getItem(MAYBE_CHANGED_KEY);
  if (noted === null) return;
  // Lời nhắc có tên tài khoản thì chỉ đúng tài khoản đó mới bỏ được nó; không biết ai vừa đăng nhập
  // thì cũng giữ. Lời nhắc không tên (không lấy được email lúc ghi) thì ai đăng nhập được cũng bỏ.
  if (noted && noted.toLowerCase() !== (email ?? '').toLowerCase()) return;
  sessionStorage.removeItem(MAYBE_CHANGED_KEY);
}

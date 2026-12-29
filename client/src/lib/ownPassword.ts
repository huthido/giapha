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
// Mất mạng, quá giờ hay 5xx sau khi gửi: server có thể đã đổi mật khẩu và thu hồi phiên này. Lần
// gọi kế tiếp sẽ đưa người dùng về màn hình đăng nhập, nơi họ dễ gõ mật khẩu cũ mà không hiểu vì
// sao sai. Ghi lại MỘT CỜ (không lưu mật khẩu) để màn hình đăng nhập nhắc cho tới khi họ đăng
// nhập được; toast tự tắt sau vài giây nên không đủ.

const MAYBE_CHANGED_KEY = 'giapha_password_maybe_changed';

export const PASSWORD_MAYBE_CHANGED_NOTICE =
  'Bạn vừa đặt mật khẩu mới khi vào hoặc tạo một gia đình, nhưng máy chủ chưa kịp trả lời nên chưa rõ mật khẩu đã được đổi hay chưa. '
  + 'Hãy thử đăng nhập bằng mật khẩu mới vừa đặt; nếu không được thì dùng mật khẩu cũ.';

/** sessionStorage: chỉ của tab này, mất khi đóng tab. */
export const rememberPasswordMaybeChanged = (): void => sessionStorage.setItem(MAYBE_CHANGED_KEY, '1');
export const passwordMaybeChanged = (): boolean => sessionStorage.getItem(MAYBE_CHANGED_KEY) === '1';
/** Gọi khi đã rõ kết quả: đăng nhập được, hoặc phiên đang dùng vừa vào / tạo gia đình thành công. */
export const forgetPasswordMaybeChanged = (): void => sessionStorage.removeItem(MAYBE_CHANGED_KEY);

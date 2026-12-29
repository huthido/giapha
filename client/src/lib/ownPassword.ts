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

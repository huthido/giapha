/**
 * Máy chủ từ chối một lần đăng nhập Google/Facebook vì email của tài khoản đó đã thuộc về một tài
 * khoản khác ở đây (xem EmailInUseError trong server/src/routes/oauth.ts) và đưa về
 * `/login?error=email_in_use&via=<cách đăng nhập của tài khoản đang giữ email>`.
 * Lời nhắc phải nói rõ người dùng cần làm gì tiếp, nên hiện cố định trên trang chứ không dùng toast.
 */
export const EMAIL_IN_USE = 'email_in_use';

export function emailInUseMessage(via: string | null): string {
  const opening = 'Email của tài khoản bạn vừa chọn đã được đăng ký ở đây.';
  switch (via) {
    case 'password': return `${opening} Hãy đăng nhập bằng email và mật khẩu.`;
    case 'google': return `${opening} Tài khoản đó đăng nhập bằng Google, hãy chọn "Google".`;
    case 'facebook': return `${opening} Tài khoản đó đăng nhập bằng Facebook, hãy chọn "Facebook".`;
    default: return `${opening} Hãy nhờ quản trị viên của gia đình kiểm tra tài khoản đó.`;
  }
}

/** Trạng thái điều hướng mang lời nhắc sang trang lời mời (không đưa lên địa chỉ). */
export interface OAuthNoticeState { oauthNotice?: string }

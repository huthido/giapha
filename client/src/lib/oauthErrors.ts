/**
 * Máy chủ từ chối một lần đăng nhập Google/Facebook vì email của tài khoản đó đã thuộc về một tài
 * khoản khác ở đây (xem EmailInUseError trong server/src/routes/oauth.ts) và đưa về
 * `/login?error=email_in_use&via=<cách đăng nhập của tài khoản đang giữ email>`.
 * `via` là `password`, `google`, `facebook`, `other`, hoặc `google_other` / `facebook_other` khi
 * tài khoản đó đăng nhập bằng chính nhà cung cấp vừa chọn nhưng nối với một tài khoản KHÁC bên đó.
 * Lời nhắc phải nói rõ người dùng cần làm gì tiếp, nên hiện cố định trên trang chứ không dùng toast.
 * Mỗi câu phải có lối ra cho người không làm theo được (không biết mật khẩu, mất tài khoản cũ).
 */
export const EMAIL_IN_USE = 'email_in_use';

export function emailInUseMessage(via: string | null): string {
  const opening = 'Email của tài khoản bạn vừa chọn đã được đăng ký ở đây.';
  const admin = 'quản trị viên của gia đình';
  switch (via) {
    case 'password':
      return `${opening} Hãy đăng nhập bằng email và mật khẩu. Nếu bạn không biết mật khẩu hoặc chưa từng `
        + `đăng ký ở đây, hãy nhờ ${admin} kiểm tra tài khoản đó và đặt lại mật khẩu.`;
    case 'google':
      return `${opening} Tài khoản đó đăng nhập bằng Google, hãy chọn "Google". Nếu không được, hãy nhờ ${admin} kiểm tra.`;
    case 'facebook':
      return `${opening} Tài khoản đó đăng nhập bằng Facebook, hãy chọn "Facebook". Nếu không được, hãy nhờ ${admin} kiểm tra.`;
    case 'google_other':
      return `${opening} Tài khoản đó nối với một tài khoản Google khác. Hãy chọn đúng tài khoản Google bạn đã dùng `
        + `trước đây; nếu không còn tài khoản đó, hãy nhờ ${admin} kiểm tra.`;
    case 'facebook_other':
      return `${opening} Tài khoản đó nối với một tài khoản Facebook khác. Hãy chọn đúng tài khoản Facebook bạn đã dùng `
        + `trước đây; nếu không còn tài khoản đó, hãy nhờ ${admin} kiểm tra.`;
    default:
      return `${opening} Hãy nhờ ${admin} kiểm tra tài khoản đó.`;
  }
}

/** Trạng thái điều hướng mang lời nhắc sang trang lời mời (không đưa lên địa chỉ). */
export interface OAuthNoticeState { oauthNotice?: string }

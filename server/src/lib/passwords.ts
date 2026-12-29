import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import db from '../db/database';
import type { AuthRequest } from '../middleware/auth';

/**
 * Tài khoản có mật khẩu thật (chuỗi băm bcrypt)? Tài khoản tạo qua Google/Facebook và hồ sơ
 * được quản lý lưu một chuỗi giữ chỗ, không đăng nhập bằng mật khẩu được.
 */
export const hasPasswordLogin = (stored: unknown): boolean =>
  typeof stored === 'string' && /^\$2[aby]\$/.test(stored);

/**
 * Giới hạn cho các thao tác hỏi mật khẩu của người đang đăng nhập (đổi mật khẩu, đặt lại mật khẩu
 * người khác, cấp quyền admin): theo tài khoản chứ không theo IP, vì kẻ đoán mật khẩu ở đây đã cầm
 * sẵn một phiên. Phải đứng SAU verifyJWT.
 */
export const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthRequest).userId as string,
  // Chỉ đếm lần thất bại: thao tác thành công không ăn vào hạn mức (quản trị viên đặt lại mật khẩu
  // cho nhiều người liên tiếp không bị chặn oan).
  skipSuccessfulRequests: true,
  message: { error: 'Quá nhiều lần thử, vui lòng thử lại sau ít phút' },
});

/**
 * Xác nhận lại danh tính trước một thao tác nhạy cảm của quản trị viên: so `supplied` với mật khẩu
 * của chính `userId`. Trả về câu lỗi để gửi cho client, hoặc null nếu được phép đi tiếp.
 *
 * Mục đích: người chỉ cầm được phiên admin (máy bỏ quên, token lộ) không làm được các thao tác
 * dẫn tới chiếm tài khoản người khác. Giới hạn đã biết: admin chỉ đăng nhập bằng Google/Facebook
 * không có mật khẩu để hỏi, nên được đi tiếp mà không xác nhận.
 */
export async function ownPasswordError(userId: string | undefined, supplied: unknown): Promise<string | null> {
  const row = db.prepare('SELECT password FROM users WHERE id = ?').get(userId) as { password: string } | undefined;
  if (!row) return 'Không tìm thấy người dùng';
  if (!hasPasswordLogin(row.password)) return null;
  if (typeof supplied !== 'string' || !supplied) return 'Hãy nhập mật khẩu của bạn để xác nhận';
  return (await bcrypt.compare(supplied, row.password)) ? null : 'Mật khẩu của bạn không đúng';
}

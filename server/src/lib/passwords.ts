import bcrypt from 'bcryptjs';
import type { Response } from 'express';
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
  // cho nhiều người liên tiếp không bị chặn oan). Lần bị từ chối vì chưa xác thực lại với
  // Google/Facebook cũng không đếm: đó không phải một lần đoán mật khẩu, và người dùng phải xác
  // thực lại rồi thử tiếp.
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode < 400 || res.locals.notAPasswordGuess === true,
  message: { error: 'Quá nhiều lần thử, vui lòng thử lại sau ít phút' },
});

/** Sau khi xác thực lại với Google/Facebook, tài khoản không có mật khẩu được làm thao tác nhạy cảm trong khoảng này. */
export const REAUTH_WINDOW_S = 10 * 60;

/** Đồng hồ lệch nhẹ giữa lúc ký và lúc kiểm (cùng một máy chủ, nên chỉ cần rất nhỏ). */
const REAUTH_FUTURE_TOLERANCE_S = 5;

/**
 * Xác nhận lại danh tính trước một thao tác nhạy cảm của quản trị viên (đặt lại mật khẩu người
 * khác, cấp quyền admin, xoá tài khoản). Trả về true nếu được đi tiếp; nếu không thì ĐÃ gửi phản
 * hồi lỗi, nơi gọi chỉ việc return.
 *
 *  - Tài khoản có mật khẩu: phải gửi đúng mật khẩu của chính mình (`supplied`). Người chỉ cầm
 *    được phiên admin (máy bỏ quên, token lộ) không làm được các thao tác này.
 *  - Tài khoản chỉ đăng nhập bằng Google/Facebook không có mật khẩu để hỏi: phiên phải vừa xác
 *    thực lại với nhà cung cấp trong REAUTH_WINDOW_S (token mang dấu `ra`, chỉ luồng xác thực lại
 *    cấp — xem lib/reauth). Đăng nhập lại bình thường KHÔNG đủ: trình duyệt còn phiên
 *    Google/Facebook thì nhà cung cấp cho qua mà không hỏi gì, nên người ngồi vào máy bỏ quên
 *    cũng làm được; token bị lộ cũng không tự có được dấu này.
 *    Mức bảo vệ của bước này bằng mức nhà cung cấp xác nhận được, xem giới hạn ghi ở lib/reauth.
 */
export async function confirmOwnIdentity(req: AuthRequest, res: Response, supplied: unknown): Promise<boolean> {
  const row = db.prepare('SELECT password FROM users WHERE id = ?').get(req.userId) as { password: string } | undefined;
  if (!row) {
    res.status(404).json({ error: 'Không tìm thấy người dùng' });
    return false;
  }

  if (!hasPasswordLogin(row.password)) {
    const age = req.tokenReauthAt === undefined ? Infinity : Date.now() / 1000 - req.tokenReauthAt;
    if (age >= -REAUTH_FUTURE_TOLERANCE_S && age <= REAUTH_WINDOW_S) return true;
    res.locals.notAPasswordGuess = true;
    res.status(403).json({
      error: 'Tài khoản của bạn đăng nhập bằng Google/Facebook nên không có mật khẩu để xác nhận. '
        + `Hãy bấm "Xác thực lại" rồi thực hiện thao tác này trong vòng ${REAUTH_WINDOW_S / 60} phút.`,
      code: 'reauth_required',
    });
    return false;
  }

  if (typeof supplied !== 'string' || !supplied) {
    res.status(400).json({ error: 'Hãy nhập mật khẩu của bạn để xác nhận' });
    return false;
  }
  if (!(await bcrypt.compare(supplied, row.password))) {
    res.status(400).json({ error: 'Mật khẩu của bạn không đúng' });
    return false;
  }
  return true;
}

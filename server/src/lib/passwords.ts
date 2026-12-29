import bcrypt from 'bcryptjs';
import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import db from '../db/database';
import type { AuthRequest } from '../middleware/auth';

/**
 * Tài khoản có mật khẩu thật (chuỗi băm bcrypt)? Tài khoản tạo qua Google/Facebook và hồ sơ
 * được quản lý lưu một chuỗi giữ chỗ, không đăng nhập bằng mật khẩu được.
 */
export const hasPasswordLogin = (stored: unknown): boolean =>
  typeof stored === 'string' && /^\$2[aby]\$/.test(stored);

/** bcrypt cắt bỏ phần sau byte thứ 72; chặn trước để mật khẩu không bị rút ngắn âm thầm. */
const MAX_PASSWORD_BYTES = 72;

/** Lỗi của mật khẩu mới, hoặc null nếu dùng được. Chung cho đổi, đặt lại và đặt mật khẩu của riêng mình. */
export function newPasswordError(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 8) return 'Mật khẩu mới phải có ít nhất 8 ký tự';
  if (Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_BYTES) return 'Mật khẩu mới quá dài';
  return null;
}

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

// ── Mật khẩu do người khác đặt không được theo tài khoản sang gia đình khác ─────────────────────
//
// Quản trị viên gia đình đặt lại được mật khẩu của tài khoản chỉ thuộc gia đình mình, và người tạo
// hồ sơ đặt mật khẩu cho hồ sơ đó: họ BIẾT mật khẩu (và có thể còn giữ một phiên đăng nhập). Nếu
// tài khoản sau đó vào thêm hoặc tạo một gia đình khác mà vẫn dùng mật khẩu ấy, người kia đăng
// nhập được vào gia đình mới dưới tên chủ tài khoản. Nên mọi thao tác đưa tài khoản vào một gia
// đình (nhận lời mời, tạo gia đình) đòi tài khoản như vậy đặt mật khẩu mới NGAY TRONG thao tác đó:
// mật khẩu cũ và mọi phiên cũ hết hiệu lực cùng lúc tài khoản có mặt ở gia đình mới.
//
// Cờ `password_known_by_other` KHÔNG BAO GIỜ tự về 0, kể cả sau bước này: máy chủ không có cách
// nào (email xác nhận…) để phân biệt chủ tài khoản với người đặt hộ đang đăng nhập bằng mật khẩu
// mình đặt. Nếu đặt mật khẩu mới là xoá được cờ, người đặt hộ chỉ cần tự tạo một gia đình trống
// dưới tên tài khoản đó, đưa mật khẩu "mới" cho chủ tài khoản, rồi chờ họ vào gia đình khác mà
// không bị hỏi gì. Giữ cờ thì LẦN NÀO vào / tạo gia đình tài khoản cũng thay mật khẩu, nên ngay
// lúc chủ tài khoản tự mình vào một gia đình, mọi người từng biết mật khẩu trước đó đều bị loại.
// Cùng lý do, tự đổi mật khẩu (POST /auth/change-password) không thay được bước này.

/** Mã lỗi: thao tác cần gửi kèm `current_password` + `new_password`. Client hiện ô đặt mật khẩu mới khi gặp mã này. */
export const OWN_PASSWORD_REQUIRED = 'own_password_required';

/**
 * passwordLimiter cho các route nhận mật khẩu mới tuỳ chọn (nhận lời mời, tạo gia đình): chỉ áp
 * dụng khi yêu cầu có gửi mật khẩu mới, để người vừa gõ sai mật khẩu nhiều lần ở chỗ khác vẫn
 * nhận được lời mời. Phải đứng SAU verifyJWT. Handler đặt `res.locals.notAPasswordGuess = true`
 * rồi hạ xuống false đúng ở lần từ chối `wrongCurrent` của prepareOwnPassword.
 */
export function ownPasswordLimiter(req: Request, res: Response, next: NextFunction): void {
  const supplied = (req.body as { new_password?: unknown } | undefined)?.new_password;
  if (supplied === undefined || supplied === null || supplied === '') { next(); return; }
  passwordLimiter(req, res, next);
}

/** Mật khẩu mới đã băm, kèm chuỗi băm nó thay thế (để phát hiện mật khẩu vừa bị đổi ở nơi khác). */
export interface OwnPassword { hashed: string; replaces: string }

/** Chuỗi băm hiện tại nếu tài khoản đang đăng nhập được bằng mật khẩu người khác từng đặt; không thì null. */
function passwordKnownByOther(userId: string): string | null {
  const row = db.prepare('SELECT password, password_known_by_other FROM users WHERE id = ?')
    .get(userId) as { password: string; password_known_by_other: number } | undefined;
  return row && row.password_known_by_other && hasPasswordLogin(row.password) ? row.password : null;
}

/**
 * Bước chuẩn bị, NGOÀI transaction (so và băm mật khẩu là bất đồng bộ). `supplied` là thân yêu
 * cầu: `new_password` và `current_password`. Trả về:
 *  - `null`: tài khoản không cần đặt mật khẩu mới, hoặc cần mà người gọi chưa gửi — khi đó
 *    takeOwnPassword trong transaction sẽ từ chối với mã OWN_PASSWORD_REQUIRED;
 *  - `{ error }`: không dùng được (400). `wrongCurrent` = sai mật khẩu hiện tại: đó là một lần
 *    đoán mật khẩu, nơi gọi phải để ownPasswordLimiter đếm;
 *  - mật khẩu đã băm, đưa cho takeOwnPassword.
 * Phải nhập đúng mật khẩu hiện tại như khi tự đổi mật khẩu: người chỉ cầm được một phiên đăng
 * nhập (máy bỏ quên, token lộ) không được nhân đó đặt luôn mật khẩu của tài khoản.
 */
export async function prepareOwnPassword(
  userId: string, supplied: { new_password?: unknown; current_password?: unknown } | undefined,
): Promise<OwnPassword | { error: string; wrongCurrent?: true } | null> {
  const stored = passwordKnownByOther(userId);
  const next = supplied?.new_password;
  if (!stored || next === undefined || next === null || next === '') return null;
  const invalid = newPasswordError(next);
  if (invalid) return { error: invalid };
  const current = supplied?.current_password;
  if (typeof current !== 'string' || !current) return { error: 'Hãy nhập mật khẩu hiện tại của bạn' };
  if (!(await bcrypt.compare(current, stored))) return { error: 'Mật khẩu hiện tại không đúng', wrongCurrent: true };
  // Đặt lại đúng mật khẩu người kia đã biết thì bước này vô nghĩa
  if (current === next) return { error: 'Mật khẩu mới phải khác mật khẩu hiện tại' };
  return { hashed: await bcrypt.hash(next as string, 10), replaces: stored };
}

/**
 * Gọi TRONG transaction của thao tác đưa tài khoản vào một gia đình, TRƯỚC khi ghi bất cứ gì.
 * Trả về `{ refused }` để nơi gọi từ chối (chưa có gì được ghi), hoặc `{ changed }`: true nếu vừa
 * thay mật khẩu — khi đó mọi phiên cũ đã hết hiệu lực, nơi gọi phải ngắt kết nối realtime của tài
 * khoản (disconnectAccount) và trả token mới.
 */
export function takeOwnPassword(
  userId: string, prepared: OwnPassword | null,
): { refused: { status: number; body: { error: string; code: string } } } | { changed: boolean } {
  const stored = passwordKnownByOther(userId);
  if (!stored) return { changed: false };
  if (!prepared) {
    return { refused: { status: 409, body: {
      error: 'Mật khẩu của tài khoản này từng do người khác đặt hộ. Hãy đặt một mật khẩu mới của riêng bạn để tiếp tục.',
      code: OWN_PASSWORD_REQUIRED,
    } } };
  }
  // Mật khẩu vừa bị đổi / đặt lại trong lúc chờ băm: mật khẩu hiện tại đã nhập không còn là nó
  if (prepared.replaces !== stored) {
    return { refused: { status: 409, body: {
      error: 'Mật khẩu của tài khoản vừa được đổi ở nơi khác, hãy thử lại',
      code: OWN_PASSWORD_REQUIRED,
    } } };
  }
  // password_known_by_other giữ nguyên 1 — xem giải thích ở đầu phần này
  db.prepare(
    `UPDATE users SET password = ?, token_version = token_version + 1, password_set_by_other = 0 WHERE id = ?`
  ).run(prepared.hashed, userId);
  return { changed: true };
}

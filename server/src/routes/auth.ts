import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import rateLimit from 'express-rate-limit';
import type { Server } from 'socket.io';
import db from '../db/database';
import {
  signJWT, verifyJWT, requireFamilyAdmin, inFamily, currentFamily, reissueForFamily, pinnedFamilyOf, AuthRequest,
} from '../middleware/auth';
import { asyncHandler } from '../lib/safe';
import { isManagedEmail } from '../lib/relations';
import { hasPasswordLogin, passwordLimiter, confirmOwnIdentity } from '../lib/passwords';
import { defaultFamilyOf, isFamilyMember, rememberFamily, roleInFamily, sessionFamilyFields } from '../lib/families';
import { soleFamilyAccount } from '../lib/scope';
import { bindIO, disconnectAccount } from '../socket/rooms';

const router = Router();

/**
 * Cột hồ sơ của chính người đăng nhập trả về cho client. KHÔNG có `role` (vai trò nay tính theo
 * gia đình, lấy từ sessionFamilyFields) và không có cột nội bộ nào (mật khẩu, token_version…).
 */
const PUBLIC_SELF_COLUMNS = 'id, name, email, avatar, bio, date_of_birth, phone, address, cover_photo';

/** index.ts gọi lúc khởi động; máy chủ socket dùng chung nằm ở socket/rooms.ts. */
export function setAuthIO(io: Server) { bindIO(io); }

// Throttle credential endpoints to slow down brute-force / signup spam.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Quá nhiều lần thử, vui lòng thử lại sau ít phút' },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** bcrypt cắt bỏ phần sau byte thứ 72; chặn trước để mật khẩu không bị rút ngắn âm thầm. */
const MAX_PASSWORD_BYTES = 72;

/** Lỗi của mật khẩu mới, hoặc null nếu dùng được. Chung cho đổi và đặt lại mật khẩu. */
function newPasswordError(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 8) return 'Mật khẩu mới phải có ít nhất 8 ký tự';
  if (Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_BYTES) return 'Mật khẩu mới quá dài';
  return null;
}

/** Hai cờ client cần để hiện mục "Đổi mật khẩu" và lời nhắc đổi mật khẩu do người khác đặt. */
function passwordFlags(row: { password: unknown; password_set_by_other: unknown }) {
  const has = hasPasswordLogin(row.password);
  return { has_password: has ? 1 : 0, must_change_password: has && row.password_set_by_other ? 1 : 0 };
}

router.post('/register', authLimiter, asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body ?? {};
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || !email || !password) {
    res.status(400).json({ error: 'Thiếu thông tin bắt buộc' });
    return;
  }
  if (typeof email !== 'string' || !EMAIL_RE.test(email) || isManagedEmail(email)) {
    res.status(400).json({ error: 'Email không hợp lệ' });
    return;
  }
  if (typeof password !== 'string' || password.length < 8) {
    res.status(400).json({ error: 'Mật khẩu phải có ít nhất 8 ký tự' });
    return;
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    res.status(409).json({ error: 'Email đã được sử dụng' });
    return;
  }
  const hashed = await bcrypt.hash(password, 10);
  const id = uuidv4();
  // Tài khoản mới chưa thuộc gia đình nào: sau đó họ tạo gia đình (thành admin của gia đình đó)
  // hoặc mở link mời. Riêng tài khoản ĐẦU TIÊN của một máy chủ còn trống là quản trị máy chủ;
  // điều kiện nằm ngay trong câu INSERT nên hai lượt đăng ký song song không cùng được quyền này.
  try {
    db.prepare(
      `INSERT INTO users (id, name, email, password, role, is_server_admin)
       VALUES (?, ?, ?, ?, 'member', CASE WHEN EXISTS (SELECT 1 FROM users) THEN 0 ELSE 1 END)`
    ).run(id, name, email, hashed);
  } catch (err) {
    // Hai yêu cầu đăng ký cùng email chạy song song: cái sau vướng UNIQUE
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      res.status(409).json({ error: 'Email đã được sử dụng' });
      return;
    }
    throw err;
  }

  const token = signJWT(id);
  const user = db.prepare(`SELECT ${PUBLIC_SELF_COLUMNS} FROM users WHERE id = ?`).get(id) as object;
  res.status(201).json({
    token,
    user: { ...user, has_password: 1, must_change_password: 0, ...sessionFamilyFields(id, null) },
  });
}));

router.post('/login', authLimiter, asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    res.status(400).json({ error: 'Thiếu email hoặc mật khẩu' });
    return;
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as any;
  if (!user) {
    res.status(401).json({ error: 'Email hoặc mật khẩu không đúng' });
    return;
  }
  const valid = await bcrypt.compare(password, user.password);
  if (!valid) {
    res.status(401).json({ error: 'Email hoặc mật khẩu không đúng' });
    return;
  }
  // Mở lại gia đình dùng gần nhất (nếu còn là thành viên). Phiên bản token lấy từ chính hàng vừa
  // kiểm mật khẩu, không đọc lại DB (xem signJWT)
  const familyId = defaultFamilyOf(user.id)?.familyId ?? null;
  const token = signJWT(user.id, user.token_version, undefined, familyId);
  const {
    password: _pw, token_version: _tv, password_set_by_other: _ps, role: _legacyRole,
    is_server_admin: _sa, last_family_id: _lf, ...safeUser
  } = user;
  res.json({ token, user: { ...safeUser, ...passwordFlags(user), ...sessionFamilyFields(user.id, familyId) } });
}));

router.get('/me', verifyJWT, (req: AuthRequest, res: Response): void => {
  const row = db.prepare(
    `SELECT ${PUBLIC_SELF_COLUMNS}, created_at,
            password, password_set_by_other, google_id, facebook_id
     FROM users WHERE id = ?`
  ).get(req.userId) as ({
    password: string; password_set_by_other: number; google_id: string | null; facebook_id: string | null;
  } & Record<string, unknown>) | undefined;
  if (!row) {
    res.status(404).json({ error: 'Không tìm thấy người dùng' });
    return;
  }
  const { password: _pw, password_set_by_other: _ps, google_id, facebook_id, ...user } = row;
  // Nhà cung cấp đã nối với tài khoản: client cần để hiện đúng nút "Xác thực lại với …"
  const oauth_providers = [google_id && 'google', facebook_id && 'facebook'].filter(Boolean);
  // family_id null = chưa có gia đình, hoặc vừa bị gỡ khỏi gia đình của phiên này: client đưa về
  // màn hình chọn / tạo gia đình (danh sách `families` cho biết còn gia đình nào để chuyển sang).
  const family = sessionFamilyFields(req.userId as string, currentFamily(req)?.familyId ?? null);
  res.json({ ...user, ...passwordFlags(row), oauth_providers, ...family });
});

// POST /auth/switch-family — mở một gia đình khác mà mình là thành viên. Gia đình đang mở nằm
// trong token nên đổi gia đình = nhận token mới; client thay token rồi tải lại dữ liệu.
router.post('/switch-family', verifyJWT, (req: AuthRequest, res: Response): void => {
  const userId = req.userId as string;
  const familyId = req.body?.family_id;
  // Không phân biệt "không tồn tại" với "không phải thành viên": không để dò ra id gia đình có thật
  if (typeof familyId !== 'string' || !familyId || !isFamilyMember(familyId, userId)) {
    res.status(404).json({ error: 'Không tìm thấy gia đình' });
    return;
  }
  rememberFamily(userId, familyId);
  // Token mới giữ nguyên hạn và dấu xác thực lại của phiên (xem reissueForFamily)
  res.json({ token: reissueForFamily(req, familyId), ...sessionFamilyFields(userId, familyId) });
});

// POST /auth/change-password — chủ tài khoản tự đổi mật khẩu. Đổi xong mọi phiên đăng nhập cũ
// (kể cả của người từng biết mật khẩu cũ) hết hiệu lực; phiên đang dùng nhận token mới.
router.post('/change-password', verifyJWT, passwordLimiter, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const { current_password, new_password } = req.body ?? {};
  if (typeof current_password !== 'string' || typeof new_password !== 'string' || !current_password) {
    res.status(400).json({ error: 'Thiếu mật khẩu hiện tại hoặc mật khẩu mới' });
    return;
  }
  const invalid = newPasswordError(new_password);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  const row = db.prepare('SELECT password FROM users WHERE id = ?').get(req.userId) as { password: string } | undefined;
  if (!row) {
    res.status(404).json({ error: 'Không tìm thấy người dùng' });
    return;
  }
  if (!hasPasswordLogin(row.password)) {
    res.status(400).json({ error: 'Tài khoản này đăng nhập bằng Google hoặc Facebook nên không có mật khẩu để đổi' });
    return;
  }
  // 400 chứ không phải 401: phiên vẫn hợp lệ, chỉ là nhập sai mật khẩu hiện tại
  if (!(await bcrypt.compare(current_password, row.password))) {
    res.status(400).json({ error: 'Mật khẩu hiện tại không đúng' });
    return;
  }
  if (current_password === new_password) {
    res.status(400).json({ error: 'Mật khẩu mới phải khác mật khẩu hiện tại' });
    return;
  }
  const hashed = await bcrypt.hash(new_password, 10);
  // `AND password = ?`: hai yêu cầu đổi cùng lúc thì chỉ một cái thắng, cái kia không đè lên
  const result = db.prepare(
    `UPDATE users SET password = ?, token_version = token_version + 1, password_set_by_other = 0
     WHERE id = ? AND password = ?`
  ).run(hashed, req.userId, row.password);
  if (result.changes === 0) {
    res.status(409).json({ error: 'Mật khẩu vừa được đổi ở nơi khác, hãy đăng nhập lại' });
    return;
  }
  // Kết nối realtime mở bằng token cũ vẫn sống nếu không ngắt; phiên vừa đổi sẽ tự nối lại bằng token mới
  disconnectAccount(req.userId as string);
  // Vừa nhập đúng mật khẩu nên phiên được hạn mới; gia đình đang mở giữ nguyên (không thì phiên
  // này âm thầm nhảy sang gia đình mà một máy khác của cùng người vừa mở)
  res.json({ token: signJWT(req.userId as string, undefined, undefined, pinnedFamilyOf(req)) });
}));

// POST /auth/reset-password — admin của gia đình đang mở đặt mật khẩu mới cho một thành viên quên
// mật khẩu (hoặc bị người khác đổi mất). Mọi phiên của thành viên đó hết hiệu lực; họ được nhắc tự
// đổi lại. CHỈ áp dụng cho tài khoản không ở gia đình nào khác: mật khẩu mở mọi gia đình của một
// người, nên admin gia đình này không được nắm đường vào gia đình khác của họ.
// Quản trị viên phải xác nhận lại danh tính (xem confirmOwnIdentity), để người chỉ cầm được phiên
// admin không đặt lại được mật khẩu người khác. Cấp quyền admin (PUT /users/:id/role) đòi cùng
// bước xác nhận đó, nên không vòng qua được bằng cách tự cấp quyền cho một tài khoản khác.
router.post('/reset-password', requireFamilyAdmin, passwordLimiter, inFamily(async (req, res): Promise<void> => {
  const { user_id, new_password, admin_password } = req.body ?? {};
  // Mọi lần từ chối TRƯỚC bước so mật khẩu (confirmOwnIdentity) không phải một lần đoán mật khẩu:
  // không tính vào hạn mức của passwordLimiter. confirmOwnIdentity không đụng tới cờ này, nên
  // phải hạ cờ ngay trước khi gọi nó.
  res.locals.notAPasswordGuess = true;
  if (typeof user_id !== 'string' || !user_id) {
    res.status(400).json({ error: 'Thiếu thành viên cần đặt lại mật khẩu' });
    return;
  }
  const invalid = newPasswordError(new_password);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  if (user_id === req.userId) {
    res.status(400).json({ error: 'Hãy dùng mục "Đổi mật khẩu" để đổi mật khẩu của chính bạn' });
    return;
  }
  // Người của gia đình khác: trả lời như không tồn tại. Kiểm TRƯỚC khi hỏi mật khẩu, để thứ tự
  // lỗi không cho biết id đó có thật hay không.
  const notFound = { error: 'Không tìm thấy thành viên' };
  const reachesOtherFamily = { error: 'Tài khoản này còn thuộc gia đình khác nên quản trị viên không đặt lại mật khẩu được' };
  if (!isFamilyMember(req.familyId, user_id)) {
    res.status(404).json(notFound);
    return;
  }
  if (!soleFamilyAccount(req.familyId, user_id)) {
    res.status(409).json(reachesOtherFamily);
    return;
  }
  // Đặt lại mật khẩu của quản trị máy chủ là lấy được quyền của cả máy chủ: admin một gia đình không được làm
  const isServerAdmin = (id: string): boolean =>
    !!(db.prepare('SELECT is_server_admin FROM users WHERE id = ?').get(id) as { is_server_admin: number } | undefined)?.is_server_admin;
  const serverAdminRefusal = { error: 'Tài khoản này là quản trị máy chủ nên quản trị viên gia đình không đặt lại mật khẩu được' };
  if (isServerAdmin(user_id)) {
    res.status(409).json(serverAdminRefusal);
    return;
  }
  res.locals.notAPasswordGuess = false;
  if (!(await confirmOwnIdentity(req, res, admin_password))) return;
  const target = db.prepare('SELECT id, password FROM users WHERE id = ?').get(user_id) as { id: string; password: string } | undefined;
  if (!target) {
    res.status(404).json(notFound);
    return;
  }
  // Hồ sơ được quản lý thì dùng "Cấp đăng nhập"; tài khoản chỉ có Google/Facebook không có mật khẩu
  if (!hasPasswordLogin(target.password)) {
    res.status(400).json({ error: 'Tài khoản này không đăng nhập bằng mật khẩu nên không có gì để đặt lại' });
    return;
  }
  const hashed = await bcrypt.hash(new_password as string, 10);
  // Kiểm lại và ghi trong một transaction: lúc chờ so và băm mật khẩu, người thao tác có thể đã bị
  // hạ quyền / bị gỡ, còn đích có thể đã rời gia đình này hoặc vừa vào thêm một gia đình khác.
  const refused = db.transaction((): { status: number; body: { error: string } } | null => {
    if (roleInFamily(req.familyId, req.userId) !== 'admin') {
      return { status: 403, body: { error: 'Chỉ quản trị viên của gia đình mới có quyền này' } };
    }
    if (!isFamilyMember(req.familyId, user_id)) return { status: 404, body: notFound };
    if (!soleFamilyAccount(req.familyId, user_id)) return { status: 409, body: reachesOtherFamily };
    if (isServerAdmin(user_id)) return { status: 409, body: serverAdminRefusal };
    const result = db.prepare(
      `UPDATE users SET password = ?, token_version = token_version + 1, password_set_by_other = 1 WHERE id = ?`
    ).run(hashed, target.id);
    // vừa bị xoá trong lúc băm mật khẩu
    return result.changes === 0 ? { status: 404, body: notFound } : null;
  }).immediate();
  if (refused) {
    res.status(refused.status).json(refused.body);
    return;
  }
  disconnectAccount(target.id);
  console.log(`[auth] Quản trị viên ${req.userId} của gia đình ${req.familyId} đã đặt lại mật khẩu của tài khoản ${target.id}`);
  res.json({ ok: true });
}));

export default router;

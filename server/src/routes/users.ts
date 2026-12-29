import { Router, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { verifyJWT, requireAdmin, isAdmin, AuthRequest } from '../middleware/auth';
import { upload, processImage } from '../middleware/upload';
import { asyncHandler } from '../lib/safe';
import { isManagedEmail, MANAGED_EMAIL_SUFFIX } from '../lib/relations';
import { passwordLimiter, confirmOwnIdentity } from '../lib/passwords';

const router = Router();

/** Các trường hồ sơ được phép sửa qua PUT /users/:id (tên cột cố định, không lấy từ client). */
const PROFILE_FIELDS = [
  'name', 'bio', 'date_of_birth', 'phone', 'address',
  'gender', 'hometown', 'occupation', 'death_date',
] as const;

/** Trả true nếu requesterId có quyền chỉnh sửa profile của targetId:
 *  - chính họ, HOẶC
 *  - admin, HOẶC
 *  - người tạo hồ sơ (managed_by), CHỈ khi hồ sơ chưa có đăng nhập riêng. Khi người thân
 *    đã được cấp tài khoản thì hồ sơ (và email thật) là của họ — cùng quy tắc với
 *    managerOf() trong routes/family.ts.
 */
function canEditProfile(requesterId: string | undefined, targetId: string): boolean {
  if (!requesterId) return false;
  if (requesterId === targetId) return true;
  if (isAdmin(requesterId)) return true;
  const target = db.prepare('SELECT managed_by, email FROM users WHERE id = ?')
    .get(targetId) as { managed_by: string | null; email: string | null } | undefined;
  return !!target?.managed_by && target.managed_by === requesterId && isManagedEmail(target.email);
}

/**
 * Cột has_login: 0 khi hồ sơ còn dùng email nội bộ (chưa có đăng nhập riêng), cùng nghĩa với cột
 * cùng tên của GET /family/tree. Client cần nó để chỉ gắn nhãn "Tài khoản được quản lý" cho hồ sơ
 * còn được người tạo thay mặt — người xem thường không được thấy email nên không tự suy ra được.
 * Câu lệnh dùng cột này phải truyền MANAGED_EMAIL_SUFFIX làm tham số ĐẦU TIÊN.
 */
const HAS_LOGIN_COL = "CASE WHEN email LIKE '%' || ? THEN 0 ELSE 1 END AS has_login";

router.get('/:id', verifyJWT, (req: AuthRequest, res: Response): void => {
  const editable = canEditProfile(req.userId, String(req.params.id));
  const cols = `id, name, avatar, bio, date_of_birth, phone, address, cover_photo, created_at, managed_by, gender, hometown, occupation, death_date, ${HAS_LOGIN_COL}`;
  // Email là PII — chỉ chủ sở hữu hoặc admin/người tạo mới thấy
  const columns = editable ? `${cols}, email` : cols;
  const user = db.prepare(
    `SELECT ${columns} FROM users WHERE id = ?`
  ).get(MANAGED_EMAIL_SUFFIX, req.params.id) as any;
  if (!user) { res.status(404).json({ error: 'Không tìm thấy' }); return; }

  const relation = db.prepare(
    'SELECT relation_type FROM relationships WHERE user_id = ? AND related_user_id = ?'
  ).get(req.userId, req.params.id) as any;

  const posts = db.prepare(
    `SELECT p.*, u.name as author_name, u.avatar as author_avatar,
     (SELECT COUNT(*) FROM reactions WHERE post_id = p.id) as reaction_count,
     (SELECT COUNT(*) FROM comments WHERE post_id = p.id) as comment_count
     FROM posts p JOIN users u ON p.author_id = u.id
     WHERE p.author_id = ? ORDER BY p.created_at DESC LIMIT 20`
  ).all(req.params.id);

  res.json({ ...user, relation: relation?.relation_type || null, posts });
});

router.put('/:id', verifyJWT, (req: AuthRequest, res: Response): void => {
  if (!canEditProfile(req.userId, String(req.params.id))) {
    res.status(403).json({ error: 'Không có quyền chỉnh sửa hồ sơ này' }); return;
  }
  const body: Record<string, unknown> = req.body ?? {};
  const targetId = req.params.id;

  // Chỉ cập nhật những trường CÓ trong body. Trường không gửi lên thì giữ nguyên
  // (trước đây gửi mỗi ngày sinh là xoá mất giới tính, quê quán, nghề nghiệp, ngày mất);
  // gửi chuỗi rỗng hoặc null nghĩa là xoá trống trường đó.
  const sets: string[] = [];
  const values: (string | null)[] = [];
  for (const field of PROFILE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const raw = body[field];
    if (raw !== null && typeof raw !== 'string') {
      res.status(400).json({ error: 'Dữ liệu hồ sơ không hợp lệ' }); return;
    }
    const value = raw === null ? null : raw.trim() || null;
    if (field === 'name' && !value) {
      res.status(400).json({ error: 'Tên không được để trống' }); return;
    }
    sets.push(`${field} = ?`);
    values.push(value);
  }
  if (sets.length) {
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values, targetId);
  }
  // has_login đi kèm managed_by: client quyết định nhãn "Tài khoản được quản lý" từ cả hai
  const user = db.prepare(
    `SELECT id, name, email, role, avatar, bio, date_of_birth, phone, address, cover_photo, managed_by, gender, hometown, occupation, death_date, ${HAS_LOGIN_COL} FROM users WHERE id = ?`
  ).get(MANAGED_EMAIL_SUFFIX, targetId);
  res.json(user);
});

router.post('/:id/avatar', verifyJWT, upload.single('avatar'), asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  if (!canEditProfile(req.userId, String(req.params.id))) { res.status(403).json({ error: 'Không có quyền' }); return; }
  if (!req.file) { res.status(400).json({ error: 'Không có file' }); return; }
  try {
    const url = await processImage(req.file.path, 'avatar');
    db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(url, req.params.id);
    res.json({ url });
  } catch (e) {
    console.error('[upload] xử lý ảnh thất bại:', e);
    res.status(500).json({ error: 'Không xử lý được ảnh' });
  }
}));

router.post('/:id/cover', verifyJWT, upload.single('cover'), asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  if (!canEditProfile(req.userId, String(req.params.id))) { res.status(403).json({ error: 'Không có quyền' }); return; }
  if (!req.file) { res.status(400).json({ error: 'Không có file' }); return; }
  try {
    const url = await processImage(req.file.path, 'cover');
    db.prepare('UPDATE users SET cover_photo = ? WHERE id = ?').run(url, req.params.id);
    res.json({ url });
  } catch (e) {
    console.error('[upload] xử lý ảnh thất bại:', e);
    res.status(500).json({ error: 'Không xử lý được ảnh' });
  }
}));

router.get('/', verifyJWT, (req: AuthRequest, res: Response): void => {
  const q = String(req.query.q ?? '').trim();
  // Admin thấy thêm email, phone, created_at, managed_by để quản lý, has_password (tài khoản có
  // mật khẩu thật — chuỗi băm bcrypt — thì mới đặt lại mật khẩu được) và has_login
  const admin = isAdmin(req.userId);
  const cols = admin
    ? `id, name, email, avatar, bio, date_of_birth, phone, address, role, created_at, managed_by, gender, hometown, occupation, death_date,
       CASE WHEN password LIKE '$2%' THEN 1 ELSE 0 END AS has_password, ${HAS_LOGIN_COL}`
    : 'id, name, avatar, bio, date_of_birth, role, gender, hometown, occupation, death_date';
  const sql = `SELECT ${cols} FROM users${q ? ' WHERE name LIKE ?' : ''} ORDER BY name`;
  // Thứ tự tham số theo thứ tự dấu ? trong câu lệnh: has_login (nếu có) rồi tới ô tìm kiếm
  const args = [...(admin ? [MANAGED_EMAIL_SUFFIX] : []), ...(q ? [`%${q}%`] : [])];
  res.json(db.prepare(sql).all(...args));
});

interface Refusal { status: number; error: string }

const adminCount = (): number =>
  (db.prepare("SELECT COUNT(*) as n FROM users WHERE role = 'admin'").get() as { n: number }).n;

/** Lý do `actorId` không được xoá tài khoản `targetId` vào lúc này, hoặc null nếu được. */
function deletionRefusal(actorId: string, targetId: string): Refusal | null {
  if (targetId === actorId) return { status: 400, error: 'Không thể xóa tài khoản của chính mình' };
  if (!isAdmin(actorId)) return { status: 403, error: 'Chỉ quản trị viên mới có quyền này' };
  const target = db.prepare('SELECT role FROM users WHERE id = ?').get(targetId) as { role: string } | undefined;
  if (!target) return { status: 404, error: 'Không tìm thấy' };
  if (target.role === 'admin' && adminCount() <= 1) return { status: 400, error: 'Không thể xóa admin cuối cùng' };
  return null;
}

// Xoá tài khoản không hoàn tác được, nên quản trị viên phải xác nhận lại danh tính (mật khẩu của
// chính mình gửi trong `admin_password`, xem confirmOwnIdentity) như khi đặt lại mật khẩu hay cấp quyền.
router.delete('/:id', verifyJWT, requireAdmin, passwordLimiter, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const targetId = String(req.params.id);
  const adminId = req.userId!;
  // Kiểm tra trước để khỏi hỏi mật khẩu cho một yêu cầu chắc chắn bị từ chối
  const early = deletionRefusal(adminId, targetId);
  if (early) { res.status(early.status).json({ error: early.error }); return; }
  if (!(await confirmOwnIdentity(req, res, req.body?.admin_password))) return;

  // Nhiều bảng có `created_by ... ON DELETE CASCADE`: xoá thẳng một người sẽ xoá luôn
  // hội thoại (kèm tin nhắn của MỌI người trong đó), sự kiện gia đình và nhánh do họ tạo.
  // Chuyển quyền sở hữu các thứ dùng chung đó trước khi xoá.
  const refused = db.transaction((): Refusal | null => {
    // Kiểm tra LẠI trong transaction: lúc chờ so mật khẩu ở trên, yêu cầu khác có thể đã xoá hoặc
    // hạ quyền người thao tác, xoá mất tài khoản đích, hoặc biến đích thành admin cuối cùng (hai
    // quản trị viên xoá nhau cùng lúc sẽ làm hệ thống không còn admin nào).
    const late = deletionRefusal(adminId, targetId);
    if (late) return late;
    const ownedConvs = db.prepare('SELECT id FROM conversations WHERE created_by = ?')
      .all(targetId) as { id: string }[];
    for (const conv of ownedConvs) {
      const heir = db.prepare(
        'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ? LIMIT 1'
      ).get(conv.id, targetId) as { user_id: string } | undefined;
      // Không còn ai khác trong hội thoại → để cascade xoá
      if (heir) db.prepare('UPDATE conversations SET created_by = ? WHERE id = ?').run(heir.user_id, conv.id);
    }
    // Sự kiện / nhánh họ tạo cho người khác hoặc cho cả nhà → giao lại cho admin đang xoá
    db.prepare(
      'UPDATE events SET created_by = ? WHERE created_by = ? AND (user_id IS NULL OR user_id != ?)'
    ).run(adminId, targetId, targetId);
    db.prepare(
      'UPDATE branches SET created_by = ? WHERE created_by = ? AND root_user_id != ?'
    ).run(adminId, targetId, targetId);
    // Hồ sơ người thân do họ tạo → admin tiếp quản để vẫn sửa được
    db.prepare('UPDATE users SET managed_by = ? WHERE managed_by = ?').run(adminId, targetId);
    const deleted = db.prepare('DELETE FROM users WHERE id = ?').run(targetId).changes;
    // Vừa đọc thấy tài khoản ở trên trong cùng transaction nên phải xoá được đúng 1 hàng; ném lỗi
    // để huỷ cả các bước chuyển quyền sở hữu phía trên thay vì báo "đã xoá" sai.
    if (deleted !== 1) throw new Error(`Xoá tài khoản ${targetId} tác động ${deleted} hàng, chờ đợi 1`);
    return null;
  })();
  if (refused) { res.status(refused.status).json({ error: refused.error }); return; }
  console.log(`[auth] Quản trị viên ${adminId} đã xoá tài khoản ${targetId}`);
  res.json({ ok: true });
}));

/**
 * Thu hồi quyền admin không hỏi mật khẩu nên không được dính hạn mức nhập sai mật khẩu: nếu không,
 * một quản trị viên vừa gõ sai nhiều lần (hoặc bị người cầm phiên cố tình làm cạn hạn mức) sẽ
 * không thu hồi được quyền của admin khác trong 15 phút.
 */
const limitWhenGrantingAdmin = (req: AuthRequest, res: Response, next: NextFunction): void => {
  if (req.body?.role === 'admin') passwordLimiter(req, res, next);
  else next();
};

// Change a member's role. Admin-only. Guarded against self-lockout: an admin
// can't change their own role, and the last remaining admin can't be demoted.
// Cấp quyền admin phải kèm mật khẩu của người thao tác (`admin_password`): quyền admin cho phép
// đặt lại mật khẩu của mọi người, nên một phiên admin bị lộ không được tự nhân bản thành admin mới.
router.put('/:id/role', verifyJWT, requireAdmin, limitWhenGrantingAdmin, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const { role, admin_password } = req.body ?? {};
  if (role !== 'admin' && role !== 'member') {
    res.status(400).json({ error: 'Vai trò không hợp lệ' }); return;
  }
  if (req.params.id === req.userId) {
    res.status(400).json({ error: 'Không thể đổi vai trò của chính mình' }); return;
  }
  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id) as { id: string; role: string } | undefined;
  if (!target) { res.status(404).json({ error: 'Không tìm thấy người dùng' }); return; }

  if (target.role === 'admin' && role === 'member' && adminCount() <= 1) {
    res.status(400).json({ error: 'Phải có ít nhất một quản trị viên' }); return;
  }

  if (role === 'admin' && target.role !== 'admin') {
    if (!(await confirmOwnIdentity(req, res, admin_password))) return;
    // Lúc chờ so mật khẩu, người thao tác có thể đã bị hạ quyền hoặc bị xoá
    if (!isAdmin(req.userId)) {
      res.status(403).json({ error: 'Chỉ quản trị viên mới có quyền này' }); return;
    }
  }

  const updated = db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id).changes;
  if (updated === 0) { res.status(404).json({ error: 'Không tìm thấy người dùng' }); return; } // vừa bị xoá
  if (role !== target.role) console.log(`[auth] Quản trị viên ${req.userId} đổi vai trò của tài khoản ${target.id}: ${target.role} → ${role}`);
  res.json({ id: req.params.id, role });
}));

export default router;

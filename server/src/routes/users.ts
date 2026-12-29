import { Router, Response, NextFunction } from 'express';
import db from '../db/database';
import { requireFamily, requireFamilyAdmin, inFamily, FamilyRequest } from '../middleware/auth';
import { upload, processImage } from '../middleware/upload';
import { isManagedEmail, MANAGED_EMAIL_SUFFIX } from '../lib/relations';
import { passwordLimiter, confirmOwnIdentity } from '../lib/passwords';
import { roleInFamily } from '../lib/families';
import {
  memberInFamily, soleFamilyAccount, familyAdminCount, familyCountOf, hasContentInOtherFamily,
} from '../lib/scope';
import { recordPersonalUpload } from '../lib/uploads';
import { disconnectAccount, emitToFamily } from '../socket/rooms';

/**
 * Thành viên của GIA ĐÌNH ĐANG MỞ. Mọi route ở đây chỉ nhìn thấy và chỉ đụng tới người là thành
 * viên của gia đình đó: id của người ở gia đình khác được trả lời 404 như không tồn tại.
 *
 * Hồ sơ cá nhân (tên, ảnh, tiểu sử…) là MỘT, dùng chung ở mọi gia đình người đó tham gia; vai trò
 * và quan hệ thì riêng từng gia đình.
 */
const router = Router();

/** Các trường hồ sơ được phép sửa qua PUT /users/:id (tên cột cố định, không lấy từ client). */
const PROFILE_FIELDS = [
  'name', 'bio', 'date_of_birth', 'phone', 'address',
  'gender', 'hometown', 'occupation', 'death_date',
] as const;

/**
 * Người gọi có được sửa hồ sơ của `targetId` (đã biết là thành viên gia đình đang mở) không:
 *  - chính họ; HOẶC
 *  - người tạo hồ sơ (managed_by), CHỈ khi hồ sơ chưa có đăng nhập riêng. Khi người thân đã được
 *    cấp tài khoản thì hồ sơ (và email thật) là của họ — cùng quy tắc với managerOf() trong
 *    routes/family.ts; HOẶC
 *  - admin của gia đình, CHỈ với tài khoản không ở gia đình nào khác: hồ sơ dùng chung cho mọi gia
 *    đình, nên admin gia đình này không được sửa cách một người hiện ra ở gia đình khác.
 */
function canEditProfile(req: FamilyRequest, targetId: string): boolean {
  if (req.userId === targetId) return true;
  const target = db.prepare('SELECT managed_by, email FROM users WHERE id = ?')
    .get(targetId) as { managed_by: string | null; email: string | null } | undefined;
  if (!target) return false;
  if (target.managed_by === req.userId && isManagedEmail(target.email)) return true;
  return req.familyRole === 'admin' && soleFamilyAccount(req.familyId, targetId);
}

/**
 * Cột has_login: 0 khi hồ sơ còn dùng email nội bộ (chưa có đăng nhập riêng), cùng nghĩa với cột
 * cùng tên của GET /family/tree. Client cần nó để chỉ gắn nhãn "Tài khoản được quản lý" cho hồ sơ
 * còn được người tạo thay mặt — người xem thường không được thấy email nên không tự suy ra được.
 * Câu lệnh dùng cột này phải truyền MANAGED_EMAIL_SUFFIX làm tham số ĐẦU TIÊN.
 */
const HAS_LOGIN_COL = "CASE WHEN u.email LIKE '%' || ? THEN 0 ELSE 1 END AS has_login";

const NOT_FOUND = { error: 'Không tìm thấy' };

router.get('/:id', requireFamily, inFamily((req, res): void => {
  const targetId = String(req.params.id);
  if (!memberInFamily(req.familyId, targetId)) { res.status(404).json(NOT_FOUND); return; }

  const editable = canEditProfile(req, targetId);
  const cols = `u.id, u.name, u.avatar, u.bio, u.date_of_birth, u.phone, u.address, u.cover_photo, u.created_at, u.managed_by, u.gender, u.hometown, u.occupation, u.death_date, ${HAS_LOGIN_COL}`;
  // Email là PII — chỉ chủ sở hữu hoặc người được sửa hồ sơ mới thấy
  const columns = editable ? `${cols}, u.email` : cols;
  const user = db.prepare(`SELECT ${columns} FROM users u WHERE u.id = ?`).get(MANAGED_EMAIL_SUFFIX, targetId) as
    Record<string, unknown> | undefined;
  if (!user) { res.status(404).json(NOT_FOUND); return; }

  const relation = db.prepare(
    'SELECT relation_type FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ?'
  ).get(req.familyId, req.userId, targetId) as { relation_type: string } | undefined;

  // Chỉ bài người đó đăng TRONG gia đình này
  const posts = db.prepare(
    `SELECT p.*, u.name as author_name, u.avatar as author_avatar,
     (SELECT COUNT(*) FROM reactions WHERE post_id = p.id) as reaction_count,
     (SELECT COUNT(*) FROM comments WHERE post_id = p.id) as comment_count
     FROM posts p JOIN users u ON p.author_id = u.id
     WHERE p.author_id = ? AND p.family_id = ? ORDER BY p.created_at DESC LIMIT 20`
  ).all(targetId, req.familyId);

  res.json({ ...user, role: roleInFamily(req.familyId, targetId), relation: relation?.relation_type || null, posts });
}));

router.put('/:id', requireFamily, inFamily((req, res): void => {
  const targetId = String(req.params.id);
  if (!memberInFamily(req.familyId, targetId)) { res.status(404).json(NOT_FOUND); return; }
  if (!canEditProfile(req, targetId)) {
    res.status(403).json({ error: 'Không có quyền chỉnh sửa hồ sơ này' }); return;
  }
  const body: Record<string, unknown> = req.body ?? {};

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
    `SELECT u.id, u.name, u.email, u.avatar, u.bio, u.date_of_birth, u.phone, u.address, u.cover_photo, u.managed_by, u.gender, u.hometown, u.occupation, u.death_date, ${HAS_LOGIN_COL} FROM users u WHERE u.id = ?`
  ).get(MANAGED_EMAIL_SUFFIX, targetId) as Record<string, unknown>;
  res.json({ ...user, role: roleInFamily(req.familyId, targetId) });
}));

/** Tải ảnh đại diện / ảnh bìa: cùng luồng, khác cột và khác cỡ ảnh. */
function imageRoute(field: 'avatar' | 'cover', column: 'avatar' | 'cover_photo') {
  return inFamily(async (req, res): Promise<void> => {
    const targetId = String(req.params.id);
    if (!memberInFamily(req.familyId, targetId)) { res.status(404).json(NOT_FOUND); return; }
    if (!canEditProfile(req, targetId)) { res.status(403).json({ error: 'Không có quyền' }); return; }
    if (!req.file) { res.status(400).json({ error: 'Không có file' }); return; }
    // Lỗi ở đây đi vào error handler chung: ảnh hỏng → 400; lỗi máy chủ → 500 có log
    const url = await processImage(req.file.path, field);
    db.transaction(() => {
      recordPersonalUpload(targetId, url);
      db.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(url, targetId);
    })();
    res.json({ url });
  });
}

router.post('/:id/avatar', requireFamily, upload.single('avatar'), imageRoute('avatar', 'avatar'));
router.post('/:id/cover', requireFamily, upload.single('cover'), imageRoute('cover', 'cover_photo'));

// GET /users — thành viên của gia đình đang mở (có ô tìm theo tên)
router.get('/', requireFamily, inFamily((req, res): void => {
  const q = String(req.query.q ?? '').trim();
  // Admin thấy thêm email, phone, created_at, managed_by để quản lý; has_password (tài khoản có
  // mật khẩu thật — chuỗi băm bcrypt — thì mới đặt lại mật khẩu được); has_login; và
  // only_this_family: 0 nghĩa là người này còn ở gia đình khác, admin chỉ gỡ được khỏi gia đình
  // chứ không đặt lại mật khẩu / sửa hồ sơ / xoá tài khoản được.
  const admin = req.familyRole === 'admin';
  const cols = admin
    ? `u.id, u.name, u.email, u.avatar, u.bio, u.date_of_birth, u.phone, u.address, m.role, u.created_at, u.managed_by, u.gender, u.hometown, u.occupation, u.death_date,
       CASE WHEN u.password LIKE '$2%' THEN 1 ELSE 0 END AS has_password, ${HAS_LOGIN_COL},
       CASE WHEN (SELECT COUNT(*) FROM family_members x WHERE x.user_id = u.id) = 1 THEN 1 ELSE 0 END AS only_this_family`
    : 'u.id, u.name, u.avatar, u.bio, u.date_of_birth, m.role, u.gender, u.hometown, u.occupation, u.death_date';
  const sql = `SELECT ${cols}
     FROM family_members m JOIN users u ON u.id = m.user_id
     WHERE m.family_id = ?${q ? ' AND u.name LIKE ?' : ''}
     ORDER BY u.name`;
  // Thứ tự tham số theo thứ tự dấu ? trong câu lệnh: has_login (nếu có), gia đình, rồi ô tìm kiếm
  const args = [...(admin ? [MANAGED_EMAIL_SUFFIX] : []), req.familyId, ...(q ? [`%${q}%`] : [])];
  res.json(db.prepare(sql).all(...args));
}));

interface Refusal { status: number; error: string }

/** Kiểm chung cho các thao tác quản trị lên một thành viên; null nếu `targetId` là thành viên khác mình. */
function memberTargetRefusal(req: FamilyRequest, targetId: string, selfError: string): Refusal | null {
  if (targetId === req.userId) return { status: 400, error: selfError };
  // Vai trò đọc lại từ DB: giữa lúc qua middleware và lúc này người thao tác có thể đã bị hạ quyền
  if (roleInFamily(req.familyId, req.userId) !== 'admin') {
    return { status: 403, error: 'Chỉ quản trị viên của gia đình mới có quyền này' };
  }
  if (!memberInFamily(req.familyId, targetId)) return { status: 404, error: 'Không tìm thấy' };
  return null;
}

const lastAdmin = (familyId: string, targetId: string): boolean =>
  roleInFamily(familyId, targetId) === 'admin' && familyAdminCount(familyId) <= 1;

/** Lý do admin gia đình không được XOÁ HẲN tài khoản `targetId` vào lúc này, hoặc null nếu được. */
function deletionRefusal(req: FamilyRequest, targetId: string): Refusal | null {
  const basic = memberTargetRefusal(req, targetId, 'Không thể xóa tài khoản của chính mình');
  if (basic) return basic;
  if (lastAdmin(req.familyId, targetId)) return { status: 400, error: 'Không thể xóa admin cuối cùng' };
  // Quản trị máy chủ là quyền của cả máy chủ, không thuộc gia đình nào: admin một gia đình không
  // được xoá tài khoản đó (máy chủ sẽ không còn ai xoá được một gia đình).
  const flags = db.prepare('SELECT is_server_admin FROM users WHERE id = ?').get(targetId) as
    { is_server_admin: number } | undefined;
  if (flags?.is_server_admin) {
    return { status: 409, error: 'Tài khoản này là quản trị máy chủ nên không xoá được. Hãy dùng "Gỡ khỏi gia đình".' };
  }
  // Xoá tài khoản xoá dây chuyền mọi thứ của người đó ở MỌI gia đình: chỉ được làm khi họ không
  // ở và không để lại gì ở gia đình nào khác.
  if (familyCountOf(targetId) !== 1 || hasContentInOtherFamily(req.familyId, targetId)) {
    return {
      status: 409,
      error: 'Tài khoản này còn thuộc (hoặc còn nội dung ở) gia đình khác nên không xoá được. Hãy dùng "Gỡ khỏi gia đình".',
    };
  }
  return null;
}

// Xoá tài khoản không hoàn tác được, nên quản trị viên phải xác nhận lại danh tính (mật khẩu của
// chính mình gửi trong `admin_password`, xem confirmOwnIdentity) như khi đặt lại mật khẩu hay cấp quyền.
router.delete('/:id', requireFamilyAdmin, passwordLimiter, inFamily(async (req, res): Promise<void> => {
  const targetId = String(req.params.id);
  const adminId = req.userId;
  // Kiểm tra trước để khỏi hỏi mật khẩu cho một yêu cầu chắc chắn bị từ chối
  const early = deletionRefusal(req, targetId);
  // Bị từ chối trước cả khi so mật khẩu: không phải một lần đoán mật khẩu, không tính vào hạn mức
  if (early) { res.locals.notAPasswordGuess = true; res.status(early.status).json({ error: early.error }); return; }
  if (!(await confirmOwnIdentity(req, res, req.body?.admin_password))) return;

  // Nhiều bảng có `created_by ... ON DELETE CASCADE`: xoá thẳng một người sẽ xoá luôn
  // hội thoại (kèm tin nhắn của MỌI người trong đó), sự kiện gia đình và nhánh do họ tạo.
  // Chuyển quyền sở hữu các thứ dùng chung đó trước khi xoá.
  const refused = db.transaction((): Refusal | null => {
    // Kiểm tra LẠI trong transaction: lúc chờ so mật khẩu ở trên, yêu cầu khác có thể đã gỡ hoặc
    // hạ quyền người thao tác, xoá mất tài khoản đích, đưa đích vào một gia đình khác, hoặc biến
    // đích thành admin cuối cùng (hai quản trị viên xoá nhau cùng lúc sẽ làm gia đình không còn admin).
    const late = deletionRefusal(req, targetId);
    if (late) return late;
    const ownedConvs = db.prepare('SELECT id FROM conversations WHERE created_by = ?')
      .all(targetId) as { id: string }[];
    for (const conv of ownedConvs) {
      const heir = db.prepare(
        `SELECT cm.user_id FROM conversation_members cm
         JOIN conversations c ON c.id = cm.conversation_id
         JOIN family_members fm ON fm.family_id = c.family_id AND fm.user_id = cm.user_id
         WHERE cm.conversation_id = ? AND cm.user_id != ? LIMIT 1`
      ).get(conv.id, targetId) as { user_id: string } | undefined;
      // Không ai trong hội thoại còn ở gia đình, nhưng hội thoại vẫn có người khác (đã bị gỡ khỏi
      // gia đình, tin nhắn của họ ở lại): giao cho admin đang xoá, không thì cascade xoá sạch tin
      // nhắn của những người đó. Chỉ khi hội thoại không còn ai khác mới để cascade xoá.
      const others = db.prepare(
        'SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id != ? LIMIT 1'
      ).get(conv.id, targetId);
      const newOwner = heir?.user_id ?? (others ? adminId : null);
      if (newOwner) db.prepare('UPDATE conversations SET created_by = ? WHERE id = ?').run(newOwner, conv.id);
    }
    // Sự kiện / nhánh họ tạo cho người khác hoặc cho cả nhà → giao lại cho admin đang xoá
    db.prepare(
      'UPDATE events SET created_by = ? WHERE family_id = ? AND created_by = ? AND (user_id IS NULL OR user_id != ?)'
    ).run(adminId, req.familyId, targetId, targetId);
    db.prepare(
      'UPDATE branches SET created_by = ? WHERE family_id = ? AND created_by = ? AND root_user_id != ?'
    ).run(adminId, req.familyId, targetId, targetId);
    // Hồ sơ người thân do họ tạo → admin tiếp quản để vẫn sửa được
    db.prepare('UPDATE users SET managed_by = ? WHERE managed_by = ?').run(adminId, targetId);
    const deleted = db.prepare('DELETE FROM users WHERE id = ?').run(targetId).changes;
    // Vừa đọc thấy tài khoản ở trên trong cùng transaction nên phải xoá được đúng 1 hàng; ném lỗi
    // để huỷ cả các bước chuyển quyền sở hữu phía trên thay vì báo "đã xoá" sai.
    if (deleted !== 1) throw new Error(`Xoá tài khoản ${targetId} tác động ${deleted} hàng, chờ đợi 1`);
    return null;
  })();
  if (refused) { res.status(refused.status).json({ error: refused.error }); return; }
  disconnectAccount(targetId);
  emitToFamily(req.familyId, 'family:updated');
  console.log(`[auth] Quản trị viên ${adminId} của gia đình ${req.familyId} đã xoá tài khoản ${targetId}`);
  res.json({ ok: true });
}));

// DELETE /users/:id/membership — GỠ một người khỏi gia đình đang mở. Tài khoản của họ còn nguyên
// (kể cả tư cách ở các gia đình khác); bài viết, ảnh, tin nhắn họ đã đăng ở lại gia đình này. Vị
// trí của họ trên cây gia đình này (node, quan hệ, yêu cầu quan hệ đang chờ) bị xoá.
router.delete('/:id/membership', requireFamilyAdmin, inFamily((req, res): void => {
  const targetId = String(req.params.id);
  const familyId = req.familyId;
  const refused = db.transaction((): Refusal | null => {
    const basic = memberTargetRefusal(req, targetId, 'Không thể tự gỡ mình khỏi gia đình');
    if (basic) return basic;
    if (lastAdmin(familyId, targetId)) return { status: 400, error: 'Không thể gỡ admin cuối cùng' };
    const target = db.prepare('SELECT email FROM users WHERE id = ?').get(targetId) as { email: string } | undefined;
    // Hồ sơ chưa có đăng nhập chỉ sống trong gia đình này: gỡ ra là thành hồ sơ mồ côi không ai mở được
    if (isManagedEmail(target?.email)) {
      return { status: 400, error: 'Hồ sơ chưa có đăng nhập không gỡ được khỏi gia đình. Hãy xoá hồ sơ nếu không cần nữa.' };
    }

    db.prepare('DELETE FROM relationships WHERE family_id = ? AND (user_id = ? OR related_user_id = ?)')
      .run(familyId, targetId, targetId);
    db.prepare(
      `DELETE FROM relationship_requests WHERE family_id = ? AND status = 'pending' AND (from_user_id = ? OR to_user_id = ?)`
    ).run(familyId, targetId, targetId);
    // Node khác đang gắn vào node của họ thì tháo ra trước khi xoá node
    const node = db.prepare('SELECT id FROM family_nodes WHERE family_id = ? AND user_id = ?')
      .get(familyId, targetId) as { id: string } | undefined;
    if (node) {
      db.prepare('UPDATE family_nodes SET parent_node_id = NULL WHERE family_id = ? AND parent_node_id = ?').run(familyId, node.id);
      db.prepare('UPDATE family_nodes SET spouse_node_id = NULL WHERE family_id = ? AND spouse_node_id = ?').run(familyId, node.id);
      db.prepare('DELETE FROM family_nodes WHERE id = ?').run(node.id);
    }
    // Hồ sơ người thân họ tạo trong gia đình này → admin đang gỡ tiếp quản để vẫn sửa được
    db.prepare(
      `UPDATE users SET managed_by = ?
       WHERE managed_by = ? AND id IN (SELECT user_id FROM family_members WHERE family_id = ?)`
    ).run(req.userId, targetId, familyId);
    db.prepare('UPDATE users SET last_family_id = NULL WHERE id = ? AND last_family_id = ?').run(targetId, familyId);
    const removed = db.prepare('DELETE FROM family_members WHERE family_id = ? AND user_id = ?').run(familyId, targetId).changes;
    if (removed !== 1) throw new Error(`Gỡ thành viên ${targetId} tác động ${removed} hàng, chờ đợi 1`);
    return null;
  }).immediate();
  if (refused) { res.status(refused.status).json({ error: refused.error }); return; }
  // Ngắt MỌI socket của họ (client tự nối lại): socket đang mở gia đình này mà còn sống thì vẫn nằm
  // trong phòng hội thoại, tiếp tục nhận tin nhắn tới khi họ tải lại trang. Nối lại thì việc vào
  // phòng được kiểm lại theo tư cách thành viên; socket của họ ở gia đình khác nối lại bình thường.
  disconnectAccount(targetId);
  emitToFamily(familyId, 'family:updated');
  console.log(`[auth] Quản trị viên ${req.userId} đã gỡ ${targetId} khỏi gia đình ${familyId}`);
  res.json({ ok: true });
}));

/**
 * Thu hồi quyền admin không hỏi mật khẩu nên không được dính hạn mức nhập sai mật khẩu: nếu không,
 * một quản trị viên vừa gõ sai nhiều lần (hoặc bị người cầm phiên cố tình làm cạn hạn mức) sẽ
 * không thu hồi được quyền của admin khác trong 15 phút.
 */
const limitWhenGrantingAdmin = (req: FamilyRequest, res: Response, next: NextFunction): void => {
  if (req.body?.role === 'admin') passwordLimiter(req, res, next);
  else next();
};

// Đổi vai trò của một thành viên TRONG gia đình đang mở. Chỉ admin của gia đình đó. Không tự đổi
// vai trò của mình, không hạ admin cuối cùng.
// Cấp quyền admin phải kèm mật khẩu của người thao tác (`admin_password`): quyền admin cho phép
// đặt lại mật khẩu của thành viên, nên một phiên admin bị lộ không được tự nhân bản thành admin mới.
router.put('/:id/role', requireFamilyAdmin, inFamily(limitWhenGrantingAdmin), inFamily(async (req, res): Promise<void> => {
  const { role, admin_password } = req.body ?? {};
  const targetId = String(req.params.id);
  if (role !== 'admin' && role !== 'member') {
    res.locals.notAPasswordGuess = true;
    res.status(400).json({ error: 'Vai trò không hợp lệ' }); return;
  }
  const early = memberTargetRefusal(req, targetId, 'Không thể đổi vai trò của chính mình');
  if (early) { res.locals.notAPasswordGuess = true; res.status(early.status).json({ error: early.error }); return; }
  const before = roleInFamily(req.familyId, targetId);

  if (role === 'admin' && before !== 'admin') {
    if (!(await confirmOwnIdentity(req, res, admin_password))) return;
  }

  // Kiểm lại và ghi trong một transaction: lúc chờ so mật khẩu, người thao tác có thể đã bị hạ
  // quyền / bị gỡ, đích có thể đã rời gia đình; hai admin hạ quyền nhau cùng lúc không được làm
  // gia đình hết admin.
  const refused = db.transaction((): Refusal | null => {
    const late = memberTargetRefusal(req, targetId, 'Không thể đổi vai trò của chính mình');
    if (late) return late;
    if (role === 'member' && lastAdmin(req.familyId, targetId)) {
      return { status: 400, error: 'Phải có ít nhất một quản trị viên' };
    }
    db.prepare('UPDATE family_members SET role = ? WHERE family_id = ? AND user_id = ?').run(role, req.familyId, targetId);
    return null;
  }).immediate();
  if (refused) { res.status(refused.status).json({ error: refused.error }); return; }
  if (role !== before) {
    console.log(`[auth] Quản trị viên ${req.userId} đổi vai trò của ${targetId} trong gia đình ${req.familyId}: ${before} → ${role}`);
  }
  res.json({ id: targetId, role });
}));

export default router;

import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { verifyJWT, requireFamily, inFamily, reissueForFamily, AuthRequest } from '../middleware/auth';
import { REVERSE } from '../lib/relations';
import { addFamilyMember, isFamilyMember, rememberFamily, sessionFamilyFields } from '../lib/families';

const router = Router();

/**
 * Lời mời đưa người nhận VÀO GIA ĐÌNH của người mời (gia đình đang mở lúc tạo lời mời), kèm quan
 * hệ với người mời nếu có nêu. Lời mời chỉ có hiệu lực khi người tạo còn là thành viên gia đình đó:
 * người đã rời / bị gỡ khỏi gia đình không còn đưa được ai vào bằng link cũ.
 */

interface InviteRow {
  id: string; token: string; family_id: string; created_by: string; relation_type: string | null;
  invitee_name: string | null; invitee_dob: string | null; invitee_gender: string | null;
  message: string | null; expires_at: string; status: string;
}

/** Lời mời còn dùng được, hoặc lý do không dùng được (mã HTTP + thông báo). */
function usableInvite(token: string): { invite: InviteRow } | { status: number; error: string } {
  const invite = db.prepare('SELECT * FROM invite_tokens WHERE token = ?').get(token) as InviteRow | undefined;
  if (!invite) return { status: 404, error: 'Lời mời không tồn tại' };
  if (invite.status === 'revoked') return { status: 410, error: 'Lời mời đã bị thu hồi' };
  if (invite.status === 'used') return { status: 410, error: 'Lời mời đã được sử dụng' };
  if (new Date(invite.expires_at) < new Date()) return { status: 410, error: 'Lời mời đã hết hạn' };
  const creatorStillMember = db.prepare(
    'SELECT 1 FROM family_members WHERE family_id = ? AND user_id = ?'
  ).get(invite.family_id, invite.created_by);
  if (!creatorStillMember) return { status: 410, error: 'Lời mời không còn hiệu lực' };
  return { invite };
}

// POST /api/invites — tạo link mời vào gia đình đang mở
router.post('/', requireFamily, inFamily((req, res): void => {
  const { invitee_name, invitee_dob, invitee_gender, relation_type, message, expires_days } = req.body ?? {};
  const days = Math.min(Math.max(1, Number(expires_days) || 7), 90);
  const expiresAt = new Date(Date.now() + days * 86400000).toISOString();

  const id    = uuidv4();
  const token = uuidv4().replace(/-/g, '');

  db.prepare(`
    INSERT INTO invite_tokens
      (id, family_id, token, created_by, relation_type, invitee_name, invitee_dob, invitee_gender, message, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, req.familyId, token, req.userId,
    relation_type || null,
    invitee_name  || null,
    invitee_dob   || null,
    invitee_gender || null,
    message       || null,
    expiresAt,
  );

  res.status(201).json({ id, token, expires_at: expiresAt });
}));

// GET /api/invites — lời mời tôi đã tạo trong gia đình đang mở
router.get('/', requireFamily, inFamily((req, res): void => {
  const invites = db.prepare(`
    SELECT i.id, i.token, i.created_by, i.relation_type, i.invitee_name, i.invitee_dob, i.invitee_gender,
           i.message, i.expires_at, i.used_by, i.used_at, i.status, i.created_at,
           u.name AS used_by_name
    FROM invite_tokens i
    LEFT JOIN users u ON i.used_by = u.id
    WHERE i.created_by = ? AND i.family_id = ?
    ORDER BY i.created_at DESC
    LIMIT 50
  `).all(req.userId, req.familyId);
  res.json(invites);
}));

// DELETE /api/invites/:id — thu hồi lời mời của mình
router.delete('/:id', requireFamily, inFamily((req, res): void => {
  // Lời mời của gia đình khác, hoặc của người khác: trả lời như không tồn tại
  const invite = db.prepare(
    'SELECT id, status FROM invite_tokens WHERE id = ? AND family_id = ? AND created_by = ?'
  ).get(req.params.id, req.familyId, req.userId) as { id: string; status: string } | undefined;
  if (!invite) { res.status(404).json({ error: 'Không tìm thấy lời mời' }); return; }
  if (invite.status === 'used') { res.status(400).json({ error: 'Lời mời đã được sử dụng, không thể thu hồi' }); return; }

  db.prepare("UPDATE invite_tokens SET status = 'revoked' WHERE id = ? AND status != 'used'").run(invite.id);
  res.json({ ok: true });
}));

// GET /api/invites/preview/:token — xem trước lời mời (CÔNG KHAI, không cần đăng nhập): ai cầm
// link cũng xem được tên gia đình và người mời, không xem được gì khác của gia đình đó.
router.get('/preview/:token', (req: Request, res: Response): void => {
  const found = usableInvite(String(req.params.token));
  if ('error' in found) { res.status(found.status).json({ error: found.error }); return; }
  const { invite } = found;
  const context = db.prepare(
    `SELECT u.id AS inviter_id, u.name AS inviter_name, u.avatar AS inviter_avatar, f.name AS family_name
     FROM users u JOIN families f ON f.id = ?
     WHERE u.id = ?`
  ).get(invite.family_id, invite.created_by) as Record<string, unknown> | undefined;
  if (!context) { res.status(410).json({ error: 'Lời mời không còn hiệu lực' }); return; }

  res.json({
    id: invite.id, token: invite.token, relation_type: invite.relation_type,
    invitee_name: invite.invitee_name, invitee_dob: invite.invitee_dob, invitee_gender: invite.invitee_gender,
    message: invite.message, expires_at: invite.expires_at, status: invite.status,
    ...context,
  });
});

// POST /api/invites/accept/:token — nhận lời mời: vào gia đình của người mời. Chỉ cần đăng nhập,
// không cần đang ở gia đình nào (tài khoản mới chưa có gia đình vào bằng đường này).
router.post('/accept/:token', verifyJWT, (req: AuthRequest, res: Response): void => {
  const userId = req.userId as string;
  const token = String(req.params.token);

  // Kiểm và ghi trong MỘT transaction: hai người cùng bấm một link thì chỉ một người vào được
  const outcome = db.transaction((): { invite: InviteRow } | { status: number; error: string } => {
    // Gọi lại sau khi CHÍNH người này đã nhận lời mời (phản hồi lần trước không về tới client:
    // mạng rớt, quá giờ): không báo "đã được sử dụng" mà trả lại token của gia đình đó, để họ
    // không bị kẹt ở ngoài một gia đình mình đã vào. Chỉ khi họ vẫn còn là thành viên — người đã
    // bị gỡ không quay lại được bằng link cũ. Không ghi gì thêm.
    const mine = db.prepare(
      `SELECT * FROM invite_tokens WHERE token = ? AND status = 'used' AND used_by = ?`
    ).get(token, userId) as InviteRow | undefined;
    if (mine && isFamilyMember(mine.family_id, userId)) return { invite: mine };

    const found = usableInvite(token);
    if ('error' in found) return found;
    const { invite } = found;
    if (invite.created_by === userId) return { status: 400, error: 'Không thể tự chấp nhận lời mời của mình' };

    const claimed = db.prepare(
      `UPDATE invite_tokens SET status = 'used', used_by = ?, used_at = datetime('now') WHERE id = ? AND status = 'pending'`
    ).run(userId, invite.id);
    if (claimed.changes !== 1) return { status: 410, error: 'Lời mời đã được sử dụng' };

    addFamilyMember(invite.family_id, userId);
    rememberFamily(userId, invite.family_id);

    // Điền thông tin hồ sơ nếu người nhận chưa có (ngày sinh, giới tính)
    db.prepare(`
      UPDATE users SET
        date_of_birth = COALESCE(date_of_birth, ?),
        gender        = COALESCE(gender, ?)
      WHERE id = ?
    `).run(invite.invitee_dob || null, invite.invitee_gender || null, userId);

    // Quan hệ hai chiều với người mời, trong gia đình của lời mời
    if (invite.relation_type) {
      const link = db.prepare(`
        INSERT OR IGNORE INTO relationships (id, family_id, user_id, related_user_id, relation_type)
        VALUES (?, ?, ?, ?, ?)
      `);
      link.run(uuidv4(), invite.family_id, invite.created_by, userId, invite.relation_type);
      const reverse = REVERSE[invite.relation_type];
      if (reverse) link.run(uuidv4(), invite.family_id, userId, invite.created_by, reverse);
    }
    return { invite };
  }).immediate();

  if ('error' in outcome) { res.status(outcome.status).json({ error: outcome.error }); return; }
  const { invite } = outcome;

  const inviter = db.prepare('SELECT id, name, avatar FROM users WHERE id = ?').get(invite.created_by);
  // Gia đình đang mở nằm trong token: trả token mới (cùng hạn với token đang dùng) để client mở
  // ngay gia đình vừa vào
  res.json({
    ok: true,
    inviter,
    token: reissueForFamily(req, invite.family_id),
    ...sessionFamilyFields(userId, invite.family_id),
  });
});

export default router;

import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily } from '../middleware/auth';
import { branchUserIds } from '../lib/relations';
import { asyncHandler } from '../lib/safe';

/**
 * Link chia sẻ cây ra ngoài. Mỗi link thuộc MỘT gia đình (gia đình người tạo đang mở lúc tạo) và
 * chỉ cho xem node / quan hệ của gia đình đó. Link chỉ có hiệu lực khi người tạo CÒN là thành viên
 * của gia đình ấy: rời hoặc bị gỡ khỏi gia đình thì mọi link họ đã phát ngừng phục vụ.
 */
const router = Router();

// BFS hai chiều — trả về tập user_id cùng thành phần liên thông với rootUserId (phần cây mà người
// tạo link nhìn thấy khi không phải admin)
function connectedUserIds(rootUserId: string, edges: { user_id: string; related_user_id: string }[]): Set<string> {
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!adj.has(e.user_id)) adj.set(e.user_id, new Set());
    adj.get(e.user_id)!.add(e.related_user_id);
    if (!adj.has(e.related_user_id)) adj.set(e.related_user_id, new Set());
    adj.get(e.related_user_id)!.add(e.user_id);
  }
  const visited = new Set<string>([rootUserId]);
  const queue = [rootUserId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nbr of adj.get(cur) ?? []) {
      if (!visited.has(nbr)) { visited.add(nbr); queue.push(nbr); }
    }
  }
  return visited;
}

// POST /api/shares — tạo link chia sẻ
router.post('/', requireFamily, inFamily(async (req, res): Promise<void> => {
  const { title, branch_id, password, expires_days } = req.body ?? {};
  if ((title != null && typeof title !== 'string') ||
      (branch_id != null && typeof branch_id !== 'string') ||
      (password != null && typeof password !== 'string')) {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }
  let expiresAt: string | null = null;
  if (expires_days != null && expires_days !== '') {
    const days = Number(expires_days);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) {
      res.status(400).json({ error: 'Số ngày hết hạn không hợp lệ' }); return;
    }
    expiresAt = new Date(Date.now() + days * 86400000).toISOString();
  }

  // Fix IDOR: chỉ cho phép nhánh do chính người dùng tạo, trong gia đình đang mở
  if (branch_id) {
    const branch = db.prepare('SELECT id FROM branches WHERE id = ? AND family_id = ? AND created_by = ?')
      .get(branch_id, req.familyId, req.userId);
    if (!branch) { res.status(403).json({ error: 'Nhánh không tồn tại hoặc bạn không có quyền' }); return; }
  }

  const id = uuidv4();
  const token = uuidv4().replace(/-/g, '');
  const passwordHash = password ? await bcrypt.hash(password, 10) : null;

  // `scope` ghi rõ phạm vi lúc tạo: nếu nhánh bị xoá về sau (branch_id thành NULL)
  // thì link nhánh KHÔNG được tự biến thành link toàn cây.
  db.prepare(`
    INSERT INTO tree_shares (id, family_id, token, created_by, branch_id, title, password_hash, expires_at, scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.familyId, token, req.userId, branch_id || null, title || null, passwordHash, expiresAt,
         branch_id ? 'branch' : 'all');

  res.status(201).json({ id, token });
}));

// GET /api/shares — link tôi đã tạo trong gia đình đang mở
router.get('/', requireFamily, inFamily((req, res): void => {
  const shares = db.prepare(`
    SELECT s.id, s.token, s.title, s.branch_id, s.expires_at, s.status, s.scope,
           s.view_count, s.created_at,
           (s.password_hash IS NOT NULL) AS has_password,
           b.name AS branch_name
    FROM tree_shares s
    LEFT JOIN branches b ON s.branch_id = b.id
    WHERE s.created_by = ? AND s.family_id = ?
    ORDER BY s.created_at DESC
    LIMIT 50
  `).all(req.userId, req.familyId);
  res.json(shares);
}));

// DELETE /api/shares/:id — thu hồi share
router.delete('/:id', requireFamily, inFamily((req, res): void => {
  const share = db.prepare('SELECT id, created_by FROM tree_shares WHERE id = ? AND family_id = ?')
    .get(req.params.id, req.familyId) as { id: string; created_by: string } | undefined;
  if (!share) { res.status(404).json({ error: 'Không tìm thấy' }); return; }
  // Người tạo, hoặc admin gia đình (để thu hồi được link của người đã phát rồi không quản nữa)
  if (share.created_by !== req.userId && req.familyRole !== 'admin') {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }

  db.prepare("UPDATE tree_shares SET status = 'revoked' WHERE id = ? AND family_id = ?").run(share.id, req.familyId);
  res.json({ ok: true });
}));

// GET /api/shares/view/:token — xem cây (public)
// Password qua header X-Share-Password (không dùng query string để tránh lộ trong logs)
router.get('/view/:token', asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const share = db.prepare(`
    SELECT s.*, u.name AS creator_name, b.root_user_id, b.name AS branch_name,
           m.user_id AS creator_member
    FROM tree_shares s
    JOIN users u ON s.created_by = u.id
    LEFT JOIN branches b ON s.branch_id = b.id AND b.family_id = s.family_id
    LEFT JOIN family_members m ON m.family_id = s.family_id AND m.user_id = s.created_by
    WHERE s.token = ?
  `).get(req.params.token) as any;

  if (!share) { res.status(404).json({ error: 'Link chia sẻ không tồn tại' }); return; }
  // Người tạo đã rời (hoặc bị gỡ khỏi) gia đình: link của họ không còn mở cây của gia đình đó
  if (!share.creator_member) {
    res.status(410).json({ error: 'Link chia sẻ không còn hiệu lực vì người tạo đã rời gia đình' }); return;
  }
  if (share.status === 'revoked') { res.status(410).json({ error: 'Link chia sẻ đã bị thu hồi' }); return; }
  if (share.expires_at && new Date(share.expires_at) < new Date()) {
    res.status(410).json({ error: 'Link chia sẻ đã hết hạn' }); return;
  }
  // Link tạo trước khi có cột `scope` mà không gắn nhánh: không biết nó vốn là link toàn cây
  // hay link của một nhánh đã bị xoá → ngừng phục vụ, người tạo cần tạo link mới.
  if (share.scope !== 'all' && share.scope !== 'branch') {
    res.status(410).json({
      error: 'Link này được tạo trước bản cập nhật bảo mật nên không còn dùng được. Hãy nhờ người chia sẻ tạo link mới.',
    }); return;
  }
  // Link được tạo cho một nhánh mà nhánh đó không còn → không rơi về chia sẻ toàn cây
  if (share.scope === 'branch' && !share.root_user_id) {
    res.status(410).json({ error: 'Nhánh được chia sẻ đã bị xoá' }); return;
  }

  // Fix password-in-query: đọc từ header X-Share-Password
  if (share.password_hash) {
    const rawPw = req.headers['x-share-password'];
    const pw = typeof rawPw === 'string' ? rawPw : '';
    if (!pw) { res.status(401).json({ error: 'Cần mật khẩu', requires_password: true }); return; }
    const ok = await bcrypt.compare(pw, share.password_hash);
    if (!ok) { res.status(401).json({ error: 'Mật khẩu không đúng', requires_password: true }); return; }
  }

  // Lấy dữ liệu cây CỦA GIA ĐÌNH của link — chỉ thông tin công khai (không có email, phone,
  // address), chỉ node của người còn là thành viên
  const allNodes = db.prepare(`
    SELECT fn.id, fn.user_id, fn.parent_node_id, fn.spouse_node_id,
           fn.generation, fn.pos_x, fn.pos_y,
           u.name, u.bio, u.date_of_birth, u.gender, u.hometown, u.managed_by,
           CASE WHEN u.avatar LIKE 'http%' THEN u.avatar
                WHEN u.oauth_avatar IS NOT NULL THEN u.oauth_avatar
                ELSE NULL END AS avatar
    FROM family_nodes fn
    JOIN family_members fm ON fm.family_id = fn.family_id AND fm.user_id = fn.user_id
    JOIN users u ON fn.user_id = u.id
    WHERE fn.family_id = ?
    ORDER BY fn.generation, fn.pos_x
  `).all(share.family_id) as any[];
  const memberIds = new Set<string>(allNodes.map(n => n.user_id));

  const allEdges = (db.prepare(`
    SELECT r.id, r.user_id, r.related_user_id, r.relation_type,
           u1.name AS user_name, u2.name AS related_name,
           fn1.id AS from_node_id, fn2.id AS to_node_id
    FROM relationships r
    JOIN users u1 ON r.user_id = u1.id
    JOIN users u2 ON r.related_user_id = u2.id
    JOIN family_nodes fn1 ON fn1.family_id = r.family_id AND fn1.user_id = r.user_id
    JOIN family_nodes fn2 ON fn2.family_id = r.family_id AND fn2.user_id = r.related_user_id
    WHERE r.family_id = ?
  `).all(share.family_id) as any[]).filter(e => memberIds.has(e.user_id) && memberIds.has(e.related_user_id));

  // Người gốc của nhánh đã rời gia đình: nhánh đang ẩn (xem routes/branches.ts), link cũng vậy
  if (share.scope === 'branch' && !memberIds.has(share.root_user_id)) {
    res.status(410).json({ error: 'Nhánh được chia sẻ không còn trên cây' }); return;
  }

  // Trong gia đình đó, link chỉ mở phần cây nối với người tạo (BFS từ người tạo), như trước nay
  const creatorIds = connectedUserIds(share.created_by, allEdges);
  let nodes = allNodes.filter((n: any) => creatorIds.has(n.user_id));
  let edges = allEdges.filter((e: any) => creatorIds.has(e.user_id) && creatorIds.has(e.related_user_id));

  // Lọc thêm theo nhánh nếu có: chỉ người gốc, hậu duệ và vợ/chồng của họ
  if (share.root_user_id) {
    const branchIds = branchUserIds(share.root_user_id, edges);
    nodes = nodes.filter((n: any) => branchIds.has(n.user_id));
    edges = edges.filter((e: any) => branchIds.has(e.user_id) && branchIds.has(e.related_user_id));
  }

  // Tăng view count
  db.prepare('UPDATE tree_shares SET view_count = view_count + 1 WHERE id = ?').run(share.id);

  res.json({
    title: share.title,
    creator_name: share.creator_name,
    branch_name: share.branch_name ?? null,
    nodes,
    edges,
  });
}));

export default router;

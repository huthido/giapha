import { Router, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily, FamilyRequest } from '../middleware/auth';
import { branchInFamily, memberInFamily, BranchRow } from '../lib/scope';

/**
 * Nhánh của cây gia phả trong GIA ĐÌNH ĐANG MỞ. Nhánh, người gốc của nhánh và người sửa nhánh đều
 * phải thuộc gia đình đó; id nhánh của gia đình khác trả 404 như không tồn tại.
 */
const router = Router();

// Chỉ nhánh mà người gốc CÒN là thành viên: người gốc rời gia đình thì nhánh ẩn đi (không xoá),
// họ được mời lại thì nhánh hiện lại.
const SELECT = `
  SELECT b.*, u.name as root_name, u.avatar as root_avatar
  FROM branches b
  JOIN users u ON b.root_user_id = u.id
  JOIN family_members m ON m.family_id = b.family_id AND m.user_id = b.root_user_id
`;

router.get('/', requireFamily, inFamily((req, res): void => {
  res.json(db.prepare(`${SELECT} WHERE b.family_id = ? ORDER BY b.created_at ASC`).all(req.familyId));
}));

router.post('/', requireFamily, inFamily((req, res): void => {
  const { name, description, root_user_id } = req.body ?? {};
  if (typeof name !== 'string' || !name.trim()) { res.status(400).json({ error: 'Cần có tên nhánh' }); return; }
  if (typeof root_user_id !== 'string' || !root_user_id) { res.status(400).json({ error: 'Cần chọn thành viên gốc' }); return; }
  if (description != null && typeof description !== 'string') { res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return; }
  if (!memberInFamily(req.familyId, root_user_id)) { res.status(404).json({ error: 'Không tìm thấy thành viên' }); return; }

  const id = uuidv4();
  db.prepare(
    'INSERT INTO branches (id, family_id, name, description, root_user_id, created_by) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, req.familyId, name.trim(), description?.trim() || null, root_user_id, req.userId);

  res.status(201).json(db.prepare(`${SELECT} WHERE b.id = ? AND b.family_id = ?`).get(id, req.familyId));
}));

/** Nhánh `:id` của gia đình đang mở mà người gọi được sửa; đã trả lời 404 / 403 nếu trả undefined. */
function editableBranch(req: FamilyRequest, res: Response): BranchRow | undefined {
  const branch = branchInFamily(req.familyId, req.params.id);
  if (!branch) { res.status(404).json({ error: 'Không tìm thấy' }); return undefined; }
  if (branch.created_by !== req.userId && req.familyRole !== 'admin') {
    res.status(403).json({ error: 'Không có quyền' }); return undefined;
  }
  return branch;
}

router.put('/:id', requireFamily, inFamily((req, res): void => {
  const branch = editableBranch(req, res);
  if (!branch) return;
  const { name, description, root_user_id } = req.body ?? {};
  if ((name != null && typeof name !== 'string') ||
      (description != null && typeof description !== 'string') ||
      (root_user_id != null && typeof root_user_id !== 'string')) {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }
  if (root_user_id && !memberInFamily(req.familyId, root_user_id)) {
    res.status(404).json({ error: 'Không tìm thấy thành viên' }); return;
  }
  db.prepare(
    'UPDATE branches SET name=COALESCE(?,name), description=?, root_user_id=COALESCE(?,root_user_id) WHERE id=? AND family_id=?'
  ).run(name?.trim() || null, description?.trim() ?? null, root_user_id || null, branch.id, req.familyId);

  res.json(db.prepare(`${SELECT} WHERE b.id = ? AND b.family_id = ?`).get(branch.id, req.familyId) ?? null);
}));

router.delete('/:id', requireFamily, inFamily((req, res): void => {
  const branch = editableBranch(req, res);
  if (!branch) return;
  db.prepare('DELETE FROM branches WHERE id = ? AND family_id = ?').run(branch.id, req.familyId);
  res.json({ ok: true });
}));

export default router;

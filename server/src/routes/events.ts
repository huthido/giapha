import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily } from '../middleware/auth';
import { eventInFamily, memberInFamily } from '../lib/scope';

/**
 * Sự kiện (sinh nhật, giỗ, họp mặt…) của GIA ĐÌNH ĐANG MỞ. Người được gắn vào sự kiện (`user_id`)
 * phải là thành viên của gia đình đó; sự kiện của gia đình khác trả 404 như không tồn tại.
 */
const router = Router();

const SELECT = `
  SELECT e.*, u.name as user_name, u.avatar as user_avatar, c.name as creator_name
  FROM events e
  LEFT JOIN users u ON e.user_id = u.id
  LEFT JOIN users c ON e.created_by = c.id
`;

const isOptionalString = (v: unknown): v is string | null | undefined => v == null || typeof v === 'string';

router.get('/', requireFamily, inFamily((req, res): void => {
  const { userId, upcoming } = req.query;
  const params: string[] = [req.familyId];
  const where: string[] = ['e.family_id = ?'];

  if (typeof userId === 'string' && userId) { where.push('e.user_id = ?'); params.push(userId); }
  if (upcoming === 'true') {
    where.push("e.date >= date('now')");
  }
  res.json(db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY e.date ASC`).all(...params));
}));

router.post('/', requireFamily, inFamily((req, res): void => {
  const { title, date, end_date, description, type = 'family', user_id } = req.body ?? {};
  if (typeof title !== 'string' || !title.trim()) { res.status(400).json({ error: 'Cần có tiêu đề' }); return; }
  if (typeof date !== 'string' || !date) { res.status(400).json({ error: 'Cần có ngày' }); return; }
  if (!isOptionalString(end_date) || !isOptionalString(description) || typeof type !== 'string' || !isOptionalString(user_id)) {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }
  if (user_id && !memberInFamily(req.familyId, user_id)) { res.status(404).json({ error: 'Không tìm thấy thành viên' }); return; }

  const id = uuidv4();
  db.prepare(
    'INSERT INTO events (id, family_id, title, date, end_date, description, type, user_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, req.familyId, title.trim(), date, end_date || null, description?.trim() || null, type, user_id || null, req.userId);

  res.status(201).json(db.prepare(`${SELECT} WHERE e.id = ?`).get(id));
}));

router.put('/:id', requireFamily, inFamily((req, res): void => {
  const event = eventInFamily(req.familyId, req.params.id);
  if (!event) { res.status(404).json({ error: 'Không tìm thấy' }); return; }
  if (event.created_by !== req.userId && req.familyRole !== 'admin') {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const { title, date, end_date, description, type, user_id } = req.body ?? {};
  if (![title, date, end_date, description, type, user_id].every(isOptionalString)) {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }
  if (user_id && !memberInFamily(req.familyId, user_id)) { res.status(404).json({ error: 'Không tìm thấy thành viên' }); return; }
  db.prepare(
    `UPDATE events SET title=COALESCE(?,title), date=COALESCE(?,date), end_date=?, description=?, type=COALESCE(?,type), user_id=?
     WHERE id=? AND family_id=?`
  ).run(title?.trim() || null, date || null, end_date || null, description?.trim() || null, type || null, user_id || null,
        event.id, req.familyId);

  res.json(db.prepare(`${SELECT} WHERE e.id = ?`).get(event.id));
}));

router.delete('/:id', requireFamily, inFamily((req, res): void => {
  const event = eventInFamily(req.familyId, req.params.id);
  if (!event) { res.status(404).json({ error: 'Không tìm thấy' }); return; }
  if (event.created_by !== req.userId && req.familyRole !== 'admin') {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  db.prepare('DELETE FROM events WHERE id = ? AND family_id = ?').run(event.id, req.familyId);
  res.json({ ok: true });
}));

export default router;

import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily } from '../middleware/auth';

/**
 * Thông báo của tôi TRONG gia đình đang mở. Thông báo sinh ra ở gia đình nào thì chỉ hiện khi
 * đang mở gia đình đó: người ở cả A và B đang mở A không thấy (và không đánh dấu đã đọc được)
 * thông báo của B.
 */
const router = Router();

router.get('/', requireFamily, inFamily((req, res): void => {
  const notifications = db.prepare(
    'SELECT * FROM notifications WHERE user_id = ? AND family_id = ? ORDER BY created_at DESC LIMIT 50'
  ).all(req.userId, req.familyId);
  res.json(notifications);
}));

router.put('/read-all', requireFamily, inFamily((req, res): void => {
  db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ? AND family_id = ?').run(req.userId, req.familyId);
  res.json({ ok: true });
}));

router.put('/:id/read', requireFamily, inFamily((req, res): void => {
  db.prepare('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ? AND family_id = ?')
    .run(req.params.id, req.userId, req.familyId);
  res.json({ ok: true });
}));

export interface NotificationRow {
  id: string;
  family_id: string;
  user_id: string;
  type: string;
  title: string;
  body: string | null;
  data: string | null;
  read: number;
  created_at: string;
}

/**
 * Ghi một thông báo cho `userId` trong gia đình `familyId` (người nhận phải là thành viên của gia
 * đình đó — trigger chặn nếu không). Phát qua socket thì dùng `emitToMember` với CÙNG gia đình.
 */
export function createNotification(
  familyId: string,
  userId: string,
  type: string,
  title: string,
  body: string,
  data: object = {}
): NotificationRow {
  const id = uuidv4();
  db.prepare(
    'INSERT INTO notifications (id, family_id, user_id, type, title, body, data) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, familyId, userId, type, title, body, JSON.stringify(data));
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) as NotificationRow;
}

export default router;

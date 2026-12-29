import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily } from '../middleware/auth';
import { upload, discardTempFiles } from '../middleware/upload';
import { allMembersInFamily, conversationFor, directPeerGone, PEER_GONE_MESSAGE } from '../lib/scope';
import { recordFamilyUploads } from '../lib/uploads';

/**
 * Hội thoại của GIA ĐÌNH ĐANG MỞ. Mỗi hội thoại thuộc một gia đình và chỉ gồm thành viên của gia
 * đình đó: không tạo được hội thoại với người của gia đình khác, và hai người cùng ở cả A lẫn B
 * có hai hội thoại riêng tách hẳn nhau (một ở A, một ở B).
 */
const router = Router();

const MESSAGE_TYPES = new Set(['text', 'image']);

router.get('/', requireFamily, inFamily((req, res): void => {
  const conversations = db.prepare(
    `SELECT c.*,
     (SELECT content FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) as last_message,
     (SELECT created_at FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) as last_message_at,
     (SELECT sender_id FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) as last_sender_id,
     (SELECT COUNT(*) FROM messages WHERE conversation_id = c.id AND NOT (read_by LIKE '%' || ? || '%') AND sender_id != ?) as unread_count
     FROM conversations c
     JOIN conversation_members cm ON c.id = cm.conversation_id
     WHERE cm.user_id = ? AND c.family_id = ?
     ORDER BY COALESCE(last_message_at, c.created_at) DESC`
  ).all(req.userId, req.userId, req.userId, req.familyId) as { id: string }[];

  // in_family = 0: người đã rời / bị gỡ khỏi gia đình (tin cũ của họ còn, nhưng họ không đọc,
  // không nhận cuộc gọi được nữa) — client dựa vào đó khoá ô nhập và nút gọi của chat riêng.
  const membersOf = db.prepare(
    `SELECT u.id, u.name, u.avatar,
            EXISTS (SELECT 1 FROM family_members fm WHERE fm.family_id = ? AND fm.user_id = u.id) AS in_family
     FROM users u
     JOIN conversation_members cm ON u.id = cm.user_id
     WHERE cm.conversation_id = ?`
  );
  res.json(conversations.map(conv => ({ ...conv, members: membersOf.all(req.familyId, conv.id) })));
}));

router.post('/', requireFamily, inFamily((req, res): void => {
  const { memberIds, name } = req.body ?? {};
  const type = req.body?.type === 'group' ? 'group' : 'direct';
  if (!Array.isArray(memberIds) || !memberIds.length || !memberIds.every(m => typeof m === 'string' && m)) {
    res.status(400).json({ error: 'Cần có thành viên' }); return;
  }
  if (name != null && typeof name !== 'string') {
    res.status(400).json({ error: 'Tên nhóm không hợp lệ' }); return;
  }

  const allMembers: string[] = [...new Set([req.userId, ...(memberIds as string[])])];
  if (allMembers.length < 2) {
    res.status(400).json({ error: 'Cần chọn ít nhất một người khác' }); return;
  }
  // Chat riêng luôn đúng hai người — không cho kèm người thứ ba vào hội thoại "riêng"
  if (type === 'direct' && allMembers.length !== 2) {
    res.status(400).json({ error: 'Chat riêng chỉ gồm hai người. Hãy tạo nhóm nếu muốn thêm người.' }); return;
  }
  // Mọi người được chọn phải là thành viên của gia đình đang mở. Người của gia đình khác được
  // trả lời y như một id không tồn tại.
  if (!allMembersInFamily(req.familyId, allMembers)) {
    res.status(400).json({ error: 'Có thành viên không tồn tại' }); return;
  }

  if (type === 'direct') {
    // Chỉ dùng lại hội thoại riêng có ĐÚNG hai người này, TRONG gia đình này
    const existing = db.prepare(
      `SELECT c.id FROM conversations c
       JOIN conversation_members cm1 ON c.id = cm1.conversation_id AND cm1.user_id = ?
       JOIN conversation_members cm2 ON c.id = cm2.conversation_id AND cm2.user_id = ?
       WHERE c.type = 'direct' AND c.family_id = ?
         AND (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = c.id) = 2`
    ).get(allMembers[0], allMembers[1], req.familyId) as { id: string } | undefined;
    if (existing) { res.json({ id: existing.id, existing: true }); return; }
  }

  const id = uuidv4();
  const insertMember = db.prepare(
    'INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, ?)'
  );
  db.transaction(() => {
    db.prepare(
      'INSERT INTO conversations (id, family_id, name, type, created_by) VALUES (?, ?, ?, ?, ?)'
    ).run(id, req.familyId, type === 'group' ? (name?.trim() || null) : null, type, req.userId);
    for (const uid of allMembers) {
      insertMember.run(id, uid, uid === req.userId ? 'admin' : 'member');
    }
  })();

  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Record<string, unknown>;
  const members = db.prepare(
    `SELECT u.id, u.name, u.avatar FROM users u
     JOIN conversation_members cm ON u.id = cm.user_id WHERE cm.conversation_id = ?`
  ).all(id);
  res.status(201).json({ ...conv, members });
}));

router.get('/:id/messages', requireFamily, inFamily((req, res): void => {
  const parsed = Number.parseInt(String(req.query.limit ?? ''), 10);
  const limit = Number.isFinite(parsed) ? Math.min(200, Math.max(1, parsed)) : 50;
  const before = typeof req.query.before === 'string' ? req.query.before : '';

  // Hội thoại của gia đình khác, hội thoại mình không ở trong và hội thoại không tồn tại: cùng một câu trả lời
  const conv = conversationFor(req.familyId, req.userId, req.params.id);
  if (!conv) { res.status(403).json({ error: 'Không có quyền' }); return; }

  const query = before
    ? `SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
       FROM messages m JOIN users u ON m.sender_id = u.id
       WHERE m.conversation_id = ? AND m.created_at < ?
       ORDER BY m.created_at DESC LIMIT ?`
    : `SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
       FROM messages m JOIN users u ON m.sender_id = u.id
       WHERE m.conversation_id = ?
       ORDER BY m.created_at DESC LIMIT ?`;

  const messages = before
    ? db.prepare(query).all(conv.id, before, limit)
    : db.prepare(query).all(conv.id, limit);

  db.prepare(
    `UPDATE messages SET read_by = json_insert(read_by, '$[#]', ?)
     WHERE conversation_id = ? AND NOT (read_by LIKE '%' || ? || '%') AND sender_id != ?`
  ).run(req.userId, conv.id, req.userId, req.userId);

  res.json(messages.reverse());
}));

router.post('/:id/messages', requireFamily, upload.array('media', 5), inFamily((req, res): void => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  const conv = conversationFor(req.familyId, req.userId, req.params.id);
  if (!conv) { discardTempFiles(files); res.status(403).json({ error: 'Không có quyền' }); return; }

  const { content, type = 'text' } = req.body ?? {};
  if ((content != null && typeof content !== 'string') || typeof type !== 'string' || !MESSAGE_TYPES.has(type)) {
    discardTempFiles(files);
    res.status(400).json({ error: 'Tin nhắn không hợp lệ' }); return;
  }
  if (directPeerGone(conv, req.userId)) {
    discardTempFiles(files);
    res.status(409).json({ error: PEER_GONE_MESSAGE }); return;
  }
  const media = files.map(f => `/uploads/${f.filename}`);
  if (!content && media.length === 0) { res.status(400).json({ error: 'Tin nhắn trống' }); return; }

  const id = uuidv4();
  db.transaction(() => {
    // Ảnh trong tin nhắn chỉ gia đình này tải được (xem lib/uploads)
    recordFamilyUploads(req.familyId, media);
    db.prepare(
      'INSERT INTO messages (id, conversation_id, sender_id, content, media, type, read_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(id, conv.id, req.userId, content || null, JSON.stringify(media), type, JSON.stringify([req.userId]));
  })();

  const message = db.prepare(
    `SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
     FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.id = ?`
  ).get(id);
  res.status(201).json(message);
}));

export default router;

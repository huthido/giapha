import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily } from '../middleware/auth';
import { upload, processFiles, discardTempFiles } from '../middleware/upload';
import { postInFamily } from '../lib/scope';
import { recordFamilyUploads } from '../lib/uploads';

/**
 * Bảng tin của GIA ĐÌNH ĐANG MỞ. Bài viết thuộc về gia đình nơi nó được đăng (không thuộc về tác
 * giả): người ở hai gia đình đăng ở A thì B không thấy; người rời gia đình để lại bài của mình.
 * Bình luận và cảm xúc đi theo bài viết — bài của gia đình khác trả 404 như không tồn tại.
 */
const router = Router();

const NOT_FOUND = { error: 'Không tìm thấy' };

/** Số nguyên không âm từ query, kẹp trong [min, max]; giá trị hỏng → mặc định. */
function boundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

router.get('/', requireFamily, inFamily((req, res): void => {
  const limit = boundedInt(req.query.limit, 20, 1, 100);
  const offset = boundedInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);

  const posts = db.prepare(
    `SELECT p.*,
     u.name as author_name, u.avatar as author_avatar,
     (SELECT COUNT(*) FROM reactions WHERE post_id = p.id) as reaction_count,
     (SELECT COUNT(*) FROM comments WHERE post_id = p.id) as comment_count,
     (SELECT type FROM reactions WHERE post_id = p.id AND user_id = ?) as my_reaction
     FROM posts p
     JOIN users u ON p.author_id = u.id
     WHERE p.family_id = ?
     ORDER BY p.created_at DESC
     LIMIT ? OFFSET ?`
  ).all(req.userId, req.familyId, limit, offset);

  res.json(posts);
}));

router.post('/', requireFamily, upload.array('media', 10), inFamily(async (req, res): Promise<void> => {
  const { content, videoUrls } = req.body ?? {};
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (content != null && typeof content !== 'string') {
    discardTempFiles(files);
    res.status(400).json({ error: 'Nội dung không hợp lệ' }); return;
  }

  // Xử lý ảnh → WebP
  let imagePaths: string[] = [];
  if (files.length) {
    try { imagePaths = await processFiles(files, 'post'); }
    catch (e: any) { res.status(400).json({ error: e.message }); return; }
  }

  // Video URLs (YouTube, Vimeo...) — chỉ lưu, không upload
  const videoList: string[] = [];
  if (videoUrls) {
    const raw = Array.isArray(videoUrls) ? videoUrls : [videoUrls];
    for (const u of raw) {
      if (typeof u === 'string' && (u.startsWith('http://') || u.startsWith('https://'))) {
        videoList.push(u.trim());
      }
    }
  }

  const media = [...imagePaths, ...videoList];
  if (!content && media.length === 0) {
    res.status(400).json({ error: 'Cần có nội dung hoặc ảnh/video' }); return;
  }

  const id = uuidv4();
  db.transaction(() => {
    // Ảnh lưu trên đĩa chỉ gia đình này tải được (xem lib/uploads)
    recordFamilyUploads(req.familyId, imagePaths);
    db.prepare('INSERT INTO posts (id, family_id, author_id, content, media) VALUES (?, ?, ?, ?, ?)')
      .run(id, req.familyId, req.userId, content || null, JSON.stringify(media));
  })();

  const post = db.prepare(
    `SELECT p.*, u.name as author_name, u.avatar as author_avatar,
     0 as reaction_count, 0 as comment_count, NULL as my_reaction
     FROM posts p JOIN users u ON p.author_id = u.id WHERE p.id = ?`
  ).get(id);
  res.status(201).json(post);
}));

router.delete('/:id', requireFamily, inFamily((req, res): void => {
  const post = postInFamily(req.familyId, req.params.id);
  if (!post) { res.status(404).json(NOT_FOUND); return; }
  if (post.author_id !== req.userId && req.familyRole !== 'admin') { res.status(403).json({ error: 'Không có quyền' }); return; }
  db.prepare('DELETE FROM posts WHERE id = ? AND family_id = ?').run(post.id, req.familyId);
  res.json({ ok: true });
}));

router.post('/:id/reactions', requireFamily, inFamily((req, res): void => {
  const post = postInFamily(req.familyId, req.params.id);
  if (!post) { res.status(404).json(NOT_FOUND); return; }
  const type = req.body?.type;
  if (typeof type !== 'string' || !type || type.length > 20) {
    res.status(400).json({ error: 'Cảm xúc không hợp lệ' }); return;
  }
  const existing = db.prepare(
    'SELECT id, type FROM reactions WHERE post_id = ? AND user_id = ?'
  ).get(post.id, req.userId) as { id: string; type: string } | undefined;

  if (existing) {
    if (existing.type === type) {
      db.prepare('DELETE FROM reactions WHERE id = ?').run(existing.id);
      res.json({ action: 'removed' });
    } else {
      db.prepare('UPDATE reactions SET type = ? WHERE id = ?').run(type, existing.id);
      res.json({ action: 'updated', type });
    }
  } else {
    db.prepare(
      'INSERT INTO reactions (id, post_id, user_id, type) VALUES (?, ?, ?, ?)'
    ).run(uuidv4(), post.id, req.userId, type);
    res.json({ action: 'added', type });
  }
}));

router.get('/:id/comments', requireFamily, inFamily((req, res): void => {
  const post = postInFamily(req.familyId, req.params.id);
  if (!post) { res.status(404).json(NOT_FOUND); return; }
  const comments = db.prepare(
    `SELECT c.*, u.name as author_name, u.avatar as author_avatar
     FROM comments c JOIN users u ON c.author_id = u.id
     WHERE c.post_id = ? ORDER BY c.created_at ASC`
  ).all(post.id);
  res.json(comments);
}));

router.post('/:id/comments', requireFamily, inFamily((req, res): void => {
  const post = postInFamily(req.familyId, req.params.id);
  if (!post) { res.status(404).json(NOT_FOUND); return; }
  const content = req.body?.content;
  if (typeof content !== 'string' || !content.trim()) { res.status(400).json({ error: 'Nội dung trống' }); return; }
  const id = uuidv4();
  db.prepare(
    'INSERT INTO comments (id, post_id, author_id, content) VALUES (?, ?, ?, ?)'
  ).run(id, post.id, req.userId, content);
  const comment = db.prepare(
    `SELECT c.*, u.name as author_name, u.avatar as author_avatar
     FROM comments c JOIN users u ON c.author_id = u.id WHERE c.id = ?`
  ).get(id);
  res.status(201).json(comment);
}));

export default router;

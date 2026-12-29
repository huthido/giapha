import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { requireFamily, inFamily } from '../middleware/auth';
import { upload, processFiles, discardTempFiles, discardProcessed } from '../middleware/upload';
import { albumInFamily } from '../lib/scope';
import { recordFamilyUploads } from '../lib/uploads';

/**
 * Album ảnh của GIA ĐÌNH ĐANG MỞ. Album (và ảnh trong đó) thuộc về gia đình nơi nó được tạo;
 * album của gia đình khác trả 404 như không tồn tại.
 */
const router = Router();

const NOT_FOUND = { error: 'Không tìm thấy' };

router.get('/', requireFamily, inFamily((req, res): void => {
  const albums = db.prepare(
    `SELECT a.*, u.name as owner_name, u.avatar as owner_avatar,
     (SELECT COUNT(*) FROM photos WHERE album_id = a.id) as photo_count,
     (SELECT url FROM photos WHERE album_id = a.id ORDER BY created_at DESC LIMIT 1) as latest_photo
     FROM albums a JOIN users u ON a.owner_id = u.id
     WHERE a.family_id = ?
     ORDER BY a.created_at DESC`
  ).all(req.familyId);
  res.json(albums);
}));

router.post('/', requireFamily, inFamily((req, res): void => {
  const { title, description, type = 'family' } = req.body ?? {};
  if (typeof title !== 'string' || !title.trim()) { res.status(400).json({ error: 'Cần có tên album' }); return; }
  if ((description != null && typeof description !== 'string') || typeof type !== 'string') {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }
  const id = uuidv4();
  db.prepare(
    'INSERT INTO albums (id, family_id, title, description, owner_id, type) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, req.familyId, title, description || null, req.userId, type);
  const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
  res.status(201).json(album);
}));

router.get('/:id/photos', requireFamily, inFamily((req, res): void => {
  const album = albumInFamily(req.familyId, req.params.id);
  if (!album) { res.status(404).json(NOT_FOUND); return; }
  const photos = db.prepare(
    `SELECT p.*, u.name as uploader_name, u.avatar as uploader_avatar
     FROM photos p JOIN users u ON p.uploader_id = u.id
     WHERE p.album_id = ? ORDER BY p.created_at DESC`
  ).all(album.id);
  res.json(photos);
}));

router.post('/:id/photos', requireFamily, upload.array('photos', 20), inFamily(async (req, res): Promise<void> => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  const album = albumInFamily(req.familyId, req.params.id);
  if (!album) { discardTempFiles(files); res.status(404).json({ error: 'Không tìm thấy album' }); return; }
  if (album.owner_id !== req.userId && req.familyRole !== 'admin') {
    discardTempFiles(files);
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  if (!files.length) { res.status(400).json({ error: 'Không có ảnh' }); return; }

  // Lỗi ở đây đi vào error handler chung: ảnh hỏng → 400; lỗi máy chủ → 500 có log
  const urls = await processFiles(files, 'photo');

  const insertPhoto = db.prepare(
    'INSERT INTO photos (id, album_id, uploader_id, url, caption) VALUES (?, ?, ?, ?, ?)'
  );
  const inserted: string[] = [];
  const stillThere = db.transaction((): boolean => {
    // Lúc chờ xử lý ảnh, album có thể đã bị xoá
    if (!albumInFamily(req.familyId, album.id)) return false;
    recordFamilyUploads(req.familyId, urls);
    for (const url of urls) {
      const photoId = uuidv4();
      insertPhoto.run(photoId, album.id, req.userId, url, null);
      inserted.push(photoId);
    }
    db.prepare('UPDATE albums SET cover_url = COALESCE(cover_url, ?) WHERE id = ? AND family_id = ?')
      .run(urls[0], album.id, req.familyId);
    return true;
  })();
  if (!stillThere) {
    await discardProcessed(urls); // ảnh đã xử lý xong nhưng không còn album để gắn vào
    res.status(404).json({ error: 'Không tìm thấy album' }); return;
  }

  const photos = db.prepare(
    `SELECT p.*, u.name as uploader_name, u.avatar as uploader_avatar
     FROM photos p JOIN users u ON p.uploader_id = u.id
     WHERE p.id IN (${inserted.map(() => '?').join(',')})
     ORDER BY p.created_at DESC`
  ).all(...inserted);
  res.status(201).json(photos);
}));

router.delete('/:albumId/photos/:photoId', requireFamily, inFamily((req, res): void => {
  // Ảnh phải nằm trong đúng album đó, và album phải thuộc gia đình đang mở
  const photo = db.prepare(
    `SELECT p.id, p.uploader_id FROM photos p JOIN albums a ON a.id = p.album_id
     WHERE p.id = ? AND p.album_id = ? AND a.family_id = ?`
  ).get(req.params.photoId, req.params.albumId, req.familyId) as { id: string; uploader_id: string } | undefined;
  if (!photo) { res.status(404).json(NOT_FOUND); return; }
  if (photo.uploader_id !== req.userId && req.familyRole !== 'admin') { res.status(403).json({ error: 'Không có quyền' }); return; }
  db.prepare('DELETE FROM photos WHERE id = ?').run(photo.id);
  res.json({ ok: true });
}));

router.delete('/:id', requireFamily, inFamily((req, res): void => {
  const album = albumInFamily(req.familyId, req.params.id);
  if (!album) { res.status(404).json(NOT_FOUND); return; }
  if (album.owner_id !== req.userId && req.familyRole !== 'admin') { res.status(403).json({ error: 'Không có quyền' }); return; }
  db.prepare('DELETE FROM albums WHERE id = ? AND family_id = ?').run(album.id, req.familyId);
  res.json({ ok: true });
}));

export default router;

import path from 'path';
import type { Request, Response } from 'express';
import { familySessionFromToken, userIdFromToken } from '../middleware/auth';
import { UPLOAD_DIR } from '../middleware/upload';
import { canReadUpload } from '../lib/uploads';

/**
 * GET /uploads/:filename — phục vụ file lưu trên đĩa, THEO GIA ĐÌNH: chỉ trả file thuộc gia đình
 * mà token đang mở, hoặc ảnh đại diện / ảnh bìa của một thành viên gia đình đó (xem lib/uploads).
 * File của gia đình khác, file không ai đăng ký và file không tồn tại đều trả cùng một 404.
 *
 * Token đi trong header Authorization hoặc `?t=` (thẻ <img> không gửi được header).
 */
export function serveUpload(req: Request, res: Response): void {
  const queryToken = typeof req.query.t === 'string' ? req.query.t : undefined;
  const rawToken = queryToken || req.headers.authorization?.split(' ')[1];
  if (!rawToken) { res.status(401).send('Unauthorized'); return; }
  const userId = userIdFromToken(rawToken);
  if (!userId) { res.status(401).send('Invalid token'); return; }
  const filename = path.basename(String(req.params.filename)); // chặn path traversal

  // Người chưa mở gia đình nào vẫn tải được ảnh đại diện / ảnh bìa của chính mình
  const familyId = familySessionFromToken(rawToken)?.familyId ?? null;
  if (!canReadUpload({ userId, familyId }, filename)) { res.status(404).send('Not found'); return; }

  res.sendFile(path.join(UPLOAD_DIR, filename), {
    headers: { 'Cache-Control': 'private, max-age=3600' },
  }, (err) => {
    // File không tồn tại → 404 gọn, không để lộ đường dẫn nội bộ qua error handler
    if (!err) return;
    const { code, status } = err as NodeJS.ErrnoException & { status?: number };
    // Người xem đóng kết nối giữa chừng: không phải lỗi của server
    if (code === 'ECONNABORTED' || res.headersSent) return;
    if (code === 'ENOENT' || status === 404) { res.status(404).send('Not found'); return; }
    // Lỗi khác (sai quyền thư mục, đĩa hỏng…) phải hiện trong log, không giả làm "không tìm thấy"
    console.error(`[uploads] không đọc được file ${filename}:`, err);
    res.status(500).send('Không đọc được file');
  });
}

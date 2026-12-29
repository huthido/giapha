import { Router } from 'express';
import { requireFamily, inFamily } from '../middleware/auth';
import { upload } from '../middleware/upload';
import { recordFamilyUploads } from '../lib/uploads';

const router = Router();

// POST /api/upload — tải một file lên (ảnh gửi trong tin nhắn). File thuộc về gia đình đang mở:
// chỉ thành viên gia đình đó tải lại được qua GET /uploads/<tên>.
router.post('/', requireFamily, upload.single('file'), inFamily((req, res): void => {
  if (!req.file) { res.status(400).json({ error: 'Không có file' }); return; }
  const url = `/uploads/${req.file.filename}`;
  recordFamilyUploads(req.familyId, [url]);
  res.json({ url, filename: req.file.filename });
}));

export default router;

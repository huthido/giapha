import { Router, Response } from 'express';
import db from '../db/database';
import { requireServerAdmin, AuthRequest } from '../middleware/auth';
import { asyncHandler } from '../lib/safe';
import { confirmOwnIdentity, passwordLimiter } from '../lib/passwords';
import { deleteFamily } from '../lib/families';
import { removeUploadFiles } from '../lib/uploads';
import { discardProcessed } from '../middleware/upload';
import { disconnectFamily } from '../socket/rooms';

/**
 * Quản trị MÁY CHỦ. Quyền này chỉ để trông coi máy chủ: biết có những gia đình nào và xoá cả một
 * gia đình. Nó KHÔNG cho đọc nội dung của gia đình nào — file này không được có route nào trả về
 * thành viên, cây, bài viết, ảnh, tin nhắn… Muốn xem nội dung một gia đình thì phải là thành viên
 * của gia đình đó như mọi người khác.
 */
const router = Router();

// GET /api/server-admin/families — chỉ: tên, số thành viên, ngày tạo
router.get('/families', requireServerAdmin, (_req: AuthRequest, res: Response): void => {
  res.json(db.prepare(
    `SELECT f.id, f.name, f.created_at,
            (SELECT COUNT(*) FROM family_members fm WHERE fm.family_id = f.id) AS member_count
     FROM families f ORDER BY f.created_at, f.id`
  ).all());
});

// DELETE /api/server-admin/families/:id — xoá HẲN một gia đình, không hoàn tác được. Phải gõ lại
// đúng tên gia đình (`confirm_name`) và xác nhận danh tính (`admin_password`, xem confirmOwnIdentity).
router.delete('/families/:id', requireServerAdmin, passwordLimiter, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const familyId = String(req.params.id);
  const family = db.prepare('SELECT name FROM families WHERE id = ?').get(familyId) as { name: string } | undefined;
  // Hai lần từ chối dưới đây không phải lần đoán mật khẩu: không tính vào hạn mức của passwordLimiter
  if (!family) {
    res.locals.notAPasswordGuess = true;
    res.status(404).json({ error: 'Không tìm thấy gia đình' }); return;
  }
  const confirmName = typeof req.body?.confirm_name === 'string' ? req.body.confirm_name.trim() : '';
  if (confirmName !== family.name) {
    res.locals.notAPasswordGuess = true;
    res.status(400).json({ error: 'Hãy gõ lại đúng tên gia đình để xác nhận xoá' }); return;
  }
  if (!(await confirmOwnIdentity(req, res, req.body?.admin_password))) return;

  // Trong lúc chờ so mật khẩu, gia đình có thể đã bị xoá hoặc đổi tên: deleteFamily kiểm lại tên
  // trong transaction và không xoá gì nếu không còn khớp.
  const deleted = deleteFamily(familyId, confirmName);
  if (!deleted) {
    res.locals.notAPasswordGuess = true;
    res.status(409).json({ error: 'Gia đình vừa thay đổi, hãy tải lại danh sách rồi thử lại' }); return;
  }
  disconnectFamily(familyId);
  const files = removeUploadFiles(deleted.files);
  console.log(
    `[server-admin] ${req.userId} đã xoá gia đình ${familyId}: ${deleted.profiles} hồ sơ không có đăng nhập, `
    + `${files.removed} file đã xoá, ${files.failed} file không xoá được, ${deleted.remoteUrls.length} ảnh trên Garage chờ xoá`,
  );
  // Ảnh trên Garage có thể tới hàng nghìn, xoá từng cái một: không bắt yêu cầu này chờ. Kết quả
  // (kể cả số ảnh KHÔNG xoá được) nằm trong log máy chủ; discardProcessed không ném lỗi.
  if (deleted.remoteUrls.length) {
    void discardProcessed(deleted.remoteUrls).then(({ removed, failed }) => {
      const report = `[server-admin] gia đình ${familyId}: đã xoá ${removed} ảnh trên Garage, ${failed} ảnh không xoá được`;
      if (failed) console.error(report); else console.log(report);
    });
  }
  res.json({
    ok: true, removed_profiles: deleted.profiles, removed_files: files.removed, files_not_removed: files.failed,
    remote_files_queued: deleted.remoteUrls.length,
  });
}));

export default router;

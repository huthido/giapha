import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import {
  verifyJWT, requireFamilyAdmin, inFamily, reissueForFamily, sessionStillValid, SESSION_EXPIRED, AuthRequest,
} from '../middleware/auth';
import { cleanFamilyName, createFamily, familiesOf, renameFamily, sessionFamilyFields } from '../lib/families';
import { asyncHandler } from '../lib/safe';
import db from '../db/database';
import { ownPasswordLimiter, prepareOwnPassword, takeOwnPassword } from '../lib/passwords';
import { disconnectAccount, emitToFamily } from '../socket/rooms';

/**
 * Gia đình của tôi: liệt kê và tạo mới. Chỉ cần đăng nhập (`verifyJWT`), KHÔNG cần đang ở trong
 * gia đình nào — đây là nơi tài khoản mới có gia đình đầu tiên. Không route nào ở đây đọc nội dung
 * của một gia đình. Quản trị gia đình đang mở: đổi tên ở đây (`PUT /current`, admin gia đình);
 * gỡ thành viên, đổi vai trò ở routes/users.ts. Xoá cả một gia đình là việc của quản trị máy chủ
 * (routes/server-admin.ts).
 */
const router = Router();

// Tạo gia đình là thao tác hiếm: giới hạn theo tài khoản để một phiên bị lộ không tạo hàng loạt.
const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthRequest).userId as string,
  // Chỉ đếm lần tạo THÀNH CÔNG: gõ sai tên vài lần không được làm người dùng bị chặn cả giờ với
  // thông báo "vừa tạo nhiều gia đình" trong khi chưa tạo được gia đình nào.
  skipFailedRequests: true,
  message: { error: 'Bạn vừa tạo nhiều gia đình, hãy thử lại sau' },
});

// GET /api/families — các gia đình tôi đang là thành viên
router.get('/', verifyJWT, (req: AuthRequest, res: Response): void => {
  res.json(familiesOf(req.userId as string));
});

// POST /api/families — tạo gia đình mới; người tạo là admin đầu tiên. Trả token của gia đình đó
// (gia đình đang mở nằm trong token) để client mở ngay.
// Tài khoản có mật khẩu từng do người khác đặt hộ phải gửi kèm `current_password` + `new_password`
// (409 `own_password_required` nếu thiếu), như khi nhận lời mời — xem lib/passwords.ts.
router.post('/', verifyJWT, createLimiter, ownPasswordLimiter, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId as string;
  // ownPasswordLimiter chỉ đếm lần nhập sai mật khẩu hiện tại
  res.locals.notAPasswordGuess = true;
  const name = cleanFamilyName(req.body?.name); // tên không hợp lệ → UserInputError → 400
  const ownPassword = await prepareOwnPassword(userId, req.body);
  if (ownPassword && 'error' in ownPassword) {
    if (ownPassword.wrongCurrent) res.locals.notAPasswordGuess = false;
    res.status(400).json({ error: ownPassword.error });
    return;
  }
  // Thay mật khẩu và tạo gia đình trong MỘT transaction: không có lúc nào tài khoản đã ở gia
  // đình mới mà mật khẩu cũ còn dùng được.
  type Refused = { refused: { status: number; body: { error: string; code: string } } };
  const outcome = db.transaction((): Refused | { familyId: string; passwordChanged: boolean } => {
    // Phiên có thể đã bị thu hồi trong lúc chờ so / băm mật khẩu ở trên (xem sessionStillValid)
    if (!sessionStillValid(req)) return { refused: { status: 401, body: SESSION_EXPIRED } };
    const own = takeOwnPassword(userId, ownPassword);
    if ('refused' in own) return own;
    return { familyId: createFamily(userId, name), passwordChanged: own.changed };
  }).immediate();
  if ('refused' in outcome) {
    res.status(outcome.refused.status).json(outcome.refused.body);
    return;
  }
  if (outcome.passwordChanged) disconnectAccount(userId);
  res.status(201).json({
    token: reissueForFamily(req, outcome.familyId),
    ...sessionFamilyFields(userId, outcome.familyId),
    ...(outcome.passwordChanged ? { password_changed: true } : {}),
  });
}));

// PUT /api/families/current — admin đổi tên gia đình ĐANG MỞ (gia đình lấy từ token, không nhận id)
router.put('/current', requireFamilyAdmin, inFamily((req, res): void => {
  const name = cleanFamilyName(req.body?.name);
  if (!renameFamily(req.familyId, name)) { res.status(404).json({ error: 'Không tìm thấy gia đình' }); return; }
  // Các tab đang mở gia đình này cập nhật tên trên thanh bên
  emitToFamily(req.familyId, 'family:renamed', { id: req.familyId, name });
  res.json({ id: req.familyId, name });
}));

export default router;

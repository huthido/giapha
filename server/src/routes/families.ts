import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { verifyJWT, reissueForFamily, AuthRequest } from '../middleware/auth';
import { cleanFamilyName, createFamily, familiesOf, sessionFamilyFields } from '../lib/families';

/**
 * Gia đình của tôi: liệt kê và tạo mới. Chỉ cần đăng nhập (`verifyJWT`), KHÔNG cần đang ở trong
 * gia đình nào — đây là nơi tài khoản mới có gia đình đầu tiên. Không route nào ở đây đọc nội dung
 * của một gia đình; việc quản trị một gia đình (đổi tên, gỡ thành viên) nằm ở các route theo
 * `requireFamilyAdmin`.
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
router.post('/', verifyJWT, createLimiter, (req: AuthRequest, res: Response): void => {
  const userId = req.userId as string;
  const name = cleanFamilyName(req.body?.name); // tên không hợp lệ → UserInputError → 400
  const familyId = createFamily(userId, name);
  res.status(201).json({
    token: reissueForFamily(req, familyId),
    ...sessionFamilyFields(userId, familyId),
  });
});

export default router;

import { Request, Response, NextFunction, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { JWT_SECRET, JWT_EXPIRES_IN } from '../config';
import db from '../db/database';
import { defaultFamilyOf, FamilyRole, roleInFamily } from '../lib/families';

/**
 * Yêu cầu đã qua `verifyJWT`: biết AI đang gọi, chưa biết họ đang ở gia đình nào. Cố ý KHÔNG có
 * trường gia đình: route đọc / ghi dữ liệu của một gia đình phải dùng `requireFamily` + `inFamily`
 * (kiểu `FamilyRequest`), không lấy gia đình từ tham số, body hay header do client gửi.
 */
export interface AuthRequest extends Request {
  userId?: string;
  /** Thời điểm token của yêu cầu này được cấp (giây kể từ epoch), tức lần đăng nhập gần nhất của phiên. */
  tokenIssuedAt?: number;
  /**
   * Thời điểm phiên này xác thực lại với Google/Facebook (giây kể từ epoch); chỉ có ở token do
   * luồng xác thực lại cấp (xem lib/reauth), token đăng nhập thường không mang.
   */
  tokenReauthAt?: number;
}

/**
 * Yêu cầu đã qua `requireFamily`: `familyId` là gia đình đang mở của phiên, lấy từ token và đã
 * kiểm người gọi CÒN là thành viên ở lần gọi này; `familyRole` là vai trò hiện tại của họ ở đó.
 */
export interface FamilyRequest extends AuthRequest {
  userId: string;
  familyId: string;
  familyRole: FamilyRole;
}

/**
 * QUYỀN ADMIN TOÀN MÁY CHỦ KIỂU CŨ (đọc `users.role`). Chỉ còn để các route chưa chuyển sang
 * theo-gia-đình biên dịch được; route đã chuyển dùng `req.familyRole` / `requireFamilyAdmin`.
 * @deprecated sẽ bị xoá khi mọi route đã chuyển xong.
 */
export function isAdmin(userId: string | undefined): boolean {
  if (!userId) return false;
  const row = db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined;
  return row?.role === 'admin';
}

/** @deprecated xem `isAdmin`; dùng `requireFamilyAdmin`. */
export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!isAdmin(req.userId)) {
    res.status(403).json({ error: 'Chỉ quản trị viên mới có quyền này' });
    return;
  }
  next();
}

/** Lấy JWT từ Authorization header hoặc query param `?t=` (dùng cho image URLs) */
export function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.split(' ')[1];
  if (typeof req.query.t === 'string') return req.query.t;
  return null;
}

interface TokenPayload { userId?: unknown; tv?: unknown; iat?: unknown; ra?: unknown; fid?: unknown }

export interface VerifiedToken {
  userId: string;
  issuedAt: number | null;
  reauthAt: number | null;
  /**
   * Gia đình ghi trong token (claim `fid`), CHƯA kiểm tư cách thành viên: dùng `familyOfToken`
   * để có gia đình dùng được. null ở token không nêu gia đình (cấp trước khi có nhiều gia đình,
   * hoặc cấp lúc người dùng chưa có gia đình nào).
   */
  claimedFamilyId: string | null;
}

const tokenVersionOf = (userId: string): number | undefined =>
  (db.prepare('SELECT token_version FROM users WHERE id = ?').get(userId) as { token_version: number } | undefined)
    ?.token_version;

/**
 * Trả về chủ nhân và thời điểm cấp của token nếu token còn dùng được, ngược lại `null`: chữ ký
 * sai, hết hạn, tài khoản không còn, hoặc token được cấp trước lần đổi mật khẩu gần nhất (số `tv`
 * trong token lệch với `users.token_version`). Token cấp trước khi có cơ chế này không mang `tv`,
 * coi như 0.
 */
export function verifyToken(token: string): VerifiedToken | null {
  let payload: TokenPayload;
  try {
    payload = jwt.verify(token, JWT_SECRET) as TokenPayload;
  } catch {
    return null; // chữ ký sai hoặc hết hạn: token không hợp lệ, không phải lỗi của server
  }
  if (typeof payload?.userId !== 'string') return null;
  const current = tokenVersionOf(payload.userId);
  if (current === undefined) return null;
  const tv = typeof payload.tv === 'number' ? payload.tv : 0;
  if (tv !== current) return null;
  return {
    userId: payload.userId,
    issuedAt: typeof payload.iat === 'number' ? payload.iat : null,
    reauthAt: typeof payload.ra === 'number' ? payload.ra : null,
    claimedFamilyId: typeof payload.fid === 'string' && payload.fid ? payload.fid : null,
  };
}

/** Như verifyToken nhưng chỉ lấy id người dùng (cho /uploads và socket). */
export function userIdFromToken(token: string): string | null {
  return verifyToken(token)?.userId ?? null;
}

export interface FamilySession { userId: string; familyId: string; familyRole: FamilyRole }

/**
 * Gia đình mà một token đã kiểm được phép dùng NGAY LÚC NÀY, hoặc null:
 *  - token nêu gia đình (`fid`): đúng gia đình đó, và chỉ khi chủ token còn là thành viên. Bị gỡ
 *    khỏi gia đình thì token đó không mở được gia đình nào (không tự nhảy sang gia đình khác: client
 *    đang hiển thị dữ liệu của gia đình cũ, phải chuyển gia đình một cách tường minh);
 *  - token không nêu gia đình: gia đình mặc định của người đó (xem `defaultFamilyOf`).
 */
export function familyOfToken(verified: VerifiedToken): FamilySession | null {
  if (verified.claimedFamilyId) {
    const role = roleInFamily(verified.claimedFamilyId, verified.userId);
    return role ? { userId: verified.userId, familyId: verified.claimedFamilyId, familyRole: role } : null;
  }
  const fallback = defaultFamilyOf(verified.userId);
  return fallback ? { userId: verified.userId, familyId: fallback.familyId, familyRole: fallback.role } : null;
}

/** Phiên theo gia đình của một token thô (cho /uploads và socket); null nếu token hỏng hoặc không có gia đình. */
export function familySessionFromToken(token: string): FamilySession | null {
  const verified = verifyToken(token);
  return verified ? familyOfToken(verified) : null;
}

// Token đã kiểm của từng yêu cầu. Để ngoài `req` cho route không với tới được `claimedFamilyId`
// (gia đình chưa kiểm tư cách thành viên).
const verifiedTokens = new WeakMap<Request, VerifiedToken>();

export function verifyJWT(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: 'Bạn chưa đăng nhập' }); return; }
  const verified = verifyToken(token);
  if (!verified) {
    // `code` để client phân biệt với các lỗi 401 khác (vd. sai mật khẩu link chia sẻ) và đưa về trang đăng nhập
    res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại', code: 'session_expired' });
    return;
  }
  verifiedTokens.set(req, verified);
  req.userId = verified.userId;
  req.tokenIssuedAt = verified.issuedAt ?? undefined;
  req.tokenReauthAt = verified.reauthAt ?? undefined;
  next();
}

/**
 * Gia đình đang mở của một yêu cầu đã qua `verifyJWT`, hoặc null khi người gọi chưa thuộc gia đình
 * nào. Dành cho các route KHÔNG bắt buộc có gia đình (`/auth/me`, chuyển gia đình…); route làm việc
 * với dữ liệu gia đình thì dùng `requireFamily`.
 */
export function currentFamily(req: AuthRequest): FamilySession | null {
  const verified = verifiedTokens.get(req);
  return verified ? familyOfToken(verified) : null;
}

/**
 * Mọi route đọc / ghi dữ liệu của một gia đình phải đi qua đây (tự gọi `verifyJWT`). Gắn
 * `familyId` + `familyRole` vào yêu cầu; handler nhận chúng qua `inFamily`. Người gọi chưa có gia
 * đình, hoặc đã bị gỡ khỏi gia đình ghi trong token → 403 `family_required` (client đưa về màn
 * hình chọn / tạo gia đình).
 */
export function requireFamily(req: AuthRequest, res: Response, next: NextFunction): void {
  verifyJWT(req, res, () => {
    const session = currentFamily(req);
    if (!session) {
      res.status(403).json({ error: 'Bạn chưa ở trong gia đình nào', code: 'family_required' });
      return;
    }
    Object.assign(req, { familyId: session.familyId, familyRole: session.familyRole });
    next();
  });
}

/** Như `requireFamily`, và người gọi phải là admin của gia đình đang mở. */
export function requireFamilyAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  requireFamily(req, res, () => {
    if ((req as FamilyRequest).familyRole !== 'admin') {
      res.status(403).json({ error: 'Chỉ quản trị viên của gia đình mới có quyền này' });
      return;
    }
    next();
  });
}

/** Chỉ quản trị máy chủ (tự gọi `verifyJWT`). Quyền này không cho đọc nội dung của gia đình nào. */
export function requireServerAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  verifyJWT(req, res, () => {
    const row = db.prepare('SELECT is_server_admin FROM users WHERE id = ?').get(req.userId) as
      { is_server_admin: number } | undefined;
    if (!row?.is_server_admin) {
      res.status(403).json({ error: 'Chỉ quản trị máy chủ mới có quyền này' });
      return;
    }
    next();
  });
}

/**
 * Bọc handler của route theo gia đình: handler nhận `FamilyRequest` với `familyId` chắc chắn có.
 * Phải đứng sau `requireFamily` / `requireFamilyAdmin`; thiếu thì mọi lần gọi route đó đều báo lỗi
 * 500 (lỗi lập trình, lộ ra ngay ở lần thử đầu) chứ không chạy với gia đình rỗng. Handler `async`
 * bị reject cũng được đưa vào error handler của Express.
 */
export function inFamily(
  handler: (req: FamilyRequest, res: Response, next: NextFunction) => void | Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    const scoped = req as Partial<FamilyRequest>;
    if (typeof scoped.userId !== 'string' || typeof scoped.familyId !== 'string' || !scoped.familyRole) {
      next(new Error(`Route ${req.method} ${req.baseUrl}${req.path} dùng inFamily() mà không đứng sau requireFamily`));
      return;
    }
    try {
      Promise.resolve(handler(req as FamilyRequest, res, next)).catch(next);
    } catch (err) {
      next(err);
    }
  };
}

/**
 * `tokenVersion`: truyền vào khi nơi gọi vừa kiểm mật khẩu trên một hàng user đã đọc — token phải
 * mang phiên bản của ĐÚNG hàng đó. Nếu đọc lại DB lúc ký, một lần đăng nhập bằng mật khẩu cũ đang
 * chờ bcrypt trong lúc chủ tài khoản đổi mật khẩu sẽ nhận token mang phiên bản mới, vẫn dùng được.
 *
 * `reauthAt` (giây kể từ epoch): CHỈ luồng xác thực lại với Google/Facebook được truyền, sau khi
 * nhà cung cấp đã xác nhận người dùng vừa đăng nhập. Token mang dấu này qua được bước xác nhận
 * danh tính của tài khoản không có mật khẩu (confirmOwnIdentity).
 *
 * `familyId`: gia đình đang mở của phiên, ghi vào claim `fid`. Nơi gọi phải vừa kiểm người này là
 * thành viên; dù vậy mỗi yêu cầu vẫn kiểm lại (xem `familyOfToken`). Bỏ trống thì token không nêu
 * gia đình và mỗi yêu cầu dùng gia đình mặc định của người đó.
 */
export function signJWT(userId: string, tokenVersion?: number, reauthAt?: number, familyId?: string | null): string {
  const tv = tokenVersion ?? tokenVersionOf(userId) ?? 0;
  const payload: { userId: string; tv: number; ra?: number; fid?: string } = { userId, tv };
  if (reauthAt !== undefined) payload.ra = Math.floor(reauthAt);
  if (familyId) payload.fid = familyId;
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
}

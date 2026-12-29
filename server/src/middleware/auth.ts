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

/** Lấy JWT từ Authorization header hoặc query param `?t=` (dùng cho image URLs) */
export function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.split(' ')[1];
  if (typeof req.query.t === 'string') return req.query.t;
  return null;
}

interface TokenPayload { userId?: unknown; tv?: unknown; iat?: unknown; exp?: unknown; ra?: unknown; fid?: unknown }

export interface VerifiedToken {
  userId: string;
  /** Số `tv` của token; đã khớp `users.token_version` lúc kiểm. */
  tokenVersion: number;
  issuedAt: number | null;
  /** Thời điểm token hết hạn (giây kể từ epoch). */
  expiresAt: number | null;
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
    tokenVersion: tv,
    issuedAt: typeof payload.iat === 'number' ? payload.iat : null,
    expiresAt: typeof payload.exp === 'number' ? payload.exp : null,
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

/**
 * Câu trả lời 401 cho phiên không còn hiệu lực. `code` để client phân biệt với các lỗi 401 khác
 * (vd. sai mật khẩu link chia sẻ) và đưa về trang đăng nhập.
 */
export const SESSION_EXPIRED = { error: 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại', code: 'session_expired' } as const;

export function verifyJWT(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: 'Bạn chưa đăng nhập' }); return; }
  const verified = verifyToken(token);
  if (!verified) {
    res.status(401).json(SESSION_EXPIRED);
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

function verifiedTokenOf(req: AuthRequest): VerifiedToken {
  const verified = verifiedTokens.get(req);
  if (!verified) throw new Error('Cần verifyJWT trước khi cấp lại token cho phiên');
  return verified;
}

/**
 * Phiên của yêu cầu này CÒN hiệu lực ngay lúc này? `verifyJWT` chỉ kiểm lúc yêu cầu tới; handler
 * có `await` (băm mật khẩu) trước khi cấp lại token phải gọi lại hàm này TRONG transaction ghi của
 * mình: trong lúc chờ, mật khẩu có thể đã được đổi ở nơi khác (mọi phiên cũ bị thu hồi), và
 * `reissueForFamily` ký theo phiên bản token MỚI NHẤT — không kiểm lại thì một phiên vừa bị thu
 * hồi nhận được token còn sống.
 */
export function sessionStillValid(req: AuthRequest): boolean {
  const verified = verifiedTokenOf(req);
  return tokenVersionOf(verified.userId) === verified.tokenVersion;
}

/**
 * Cấp lại token cho CHÍNH phiên này, mở gia đình `familyId` (nơi gọi đã kiểm tư cách thành viên):
 * dùng khi chuyển gia đình, tạo gia đình, nhận lời mời. Token mới GIỮ NGUYÊN hạn và dấu xác thực
 * lại của token đang dùng — người gọi không xác thực thêm gì, nên không được nhận phiên dài hơn:
 * nếu không, ai cầm một token lộ cứ chuyển gia đình là gia hạn phiên mãi mãi.
 */
export function reissueForFamily(req: AuthRequest, familyId: string): string {
  const verified = verifiedTokenOf(req);
  return signJWT(verified.userId, undefined, verified.reauthAt ?? undefined, familyId, verified.expiresAt ?? undefined);
}

/**
 * Gia đình mà token của phiên này gắn với, để token cấp lại sau khi XÁC THỰC LẠI (đổi mật khẩu)
 * vẫn mở đúng gia đình client đang hiển thị: gia đình ghi trong token — kể cả khi người gọi vừa
 * bị gỡ khỏi đó (token mới khi ấy cũng không mở được gia đình nào, không tự nhảy sang gia đình
 * khác) — hoặc, với token không nêu gia đình, gia đình mặc định ngay lúc này.
 */
export function pinnedFamilyOf(req: AuthRequest): string | null {
  const verified = verifiedTokenOf(req);
  return verified.claimedFamilyId ?? defaultFamilyOf(verified.userId)?.familyId ?? null;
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
 *
 * `expiresAt` (giây kể từ epoch): hạn tuyệt đối của token. CHỈ bỏ trống (= hạn đầy đủ tính từ
 * bây giờ) khi người dùng vừa xác thực thật (đăng nhập, đăng ký, đổi mật khẩu). Cấp lại token cho
 * một phiên đang có thì dùng `reissueForFamily`, hàm đó giữ nguyên hạn cũ.
 */
export function signJWT(
  userId: string, tokenVersion?: number, reauthAt?: number, familyId?: string | null, expiresAt?: number,
): string {
  const tv = tokenVersion ?? tokenVersionOf(userId) ?? 0;
  const payload: { userId: string; tv: number; ra?: number; fid?: string; exp?: number } = { userId, tv };
  if (reauthAt !== undefined) payload.ra = Math.floor(reauthAt);
  if (familyId) payload.fid = familyId;
  if (expiresAt !== undefined) {
    payload.exp = Math.floor(expiresAt);
    return jwt.sign(payload, JWT_SECRET);
  }
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
}

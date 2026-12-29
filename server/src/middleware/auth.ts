import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { JWT_SECRET, JWT_EXPIRES_IN } from '../config';
import db from '../db/database';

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

/** True if the user holds the global admin role (can edit any member's data). */
export function isAdmin(userId: string | undefined): boolean {
  if (!userId) return false;
  const row = db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined;
  return row?.role === 'admin';
}

/** Gate a route to admins only. Must run after verifyJWT. */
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

interface TokenPayload { userId?: unknown; tv?: unknown; iat?: unknown; ra?: unknown }

export interface VerifiedToken { userId: string; issuedAt: number | null; reauthAt: number | null }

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
  };
}

/** Như verifyToken nhưng chỉ lấy id người dùng (cho /uploads và socket). */
export function userIdFromToken(token: string): string | null {
  return verifyToken(token)?.userId ?? null;
}

export function verifyJWT(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: 'Bạn chưa đăng nhập' }); return; }
  const verified = verifyToken(token);
  if (!verified) {
    // `code` để client phân biệt với các lỗi 401 khác (vd. sai mật khẩu link chia sẻ) và đưa về trang đăng nhập
    res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại', code: 'session_expired' });
    return;
  }
  req.userId = verified.userId;
  req.tokenIssuedAt = verified.issuedAt ?? undefined;
  req.tokenReauthAt = verified.reauthAt ?? undefined;
  next();
}

/**
 * `tokenVersion`: truyền vào khi nơi gọi vừa kiểm mật khẩu trên một hàng user đã đọc — token phải
 * mang phiên bản của ĐÚNG hàng đó. Nếu đọc lại DB lúc ký, một lần đăng nhập bằng mật khẩu cũ đang
 * chờ bcrypt trong lúc chủ tài khoản đổi mật khẩu sẽ nhận token mang phiên bản mới, vẫn dùng được.
 *
 * `reauthAt` (giây kể từ epoch): CHỈ luồng xác thực lại với Google/Facebook được truyền, sau khi
 * nhà cung cấp đã xác nhận người dùng vừa đăng nhập. Token mang dấu này qua được bước xác nhận
 * danh tính của tài khoản không có mật khẩu (confirmOwnIdentity).
 */
export function signJWT(userId: string, tokenVersion?: number, reauthAt?: number): string {
  const tv = tokenVersion ?? tokenVersionOf(userId) ?? 0;
  const payload = reauthAt === undefined ? { userId, tv } : { userId, tv, ra: Math.floor(reauthAt) };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
}

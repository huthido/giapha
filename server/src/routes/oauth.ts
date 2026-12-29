import { Router, Request, Response, NextFunction } from 'express';
import passport from 'passport';
import {
  Strategy as GoogleStrategy, GoogleCallbackParameters, Profile as GoogleProfile,
} from 'passport-google-oauth20';
import { Strategy as FacebookStrategy } from 'passport-facebook';
import { v4 as uuidv4 } from 'uuid';
import rateLimit from 'express-rate-limit';
import db from '../db/database';
import { signJWT, verifyJWT, pinnedFamilyOf, AuthRequest } from '../middleware/auth';
import { defaultFamilyOf } from '../lib/families';
import { isManagedEmail } from '../lib/relations';
import { hasPasswordLogin } from '../lib/passwords';
import {
  OAuthProvider, PendingReauth, Freshness, ReauthFailure,
  isOAuthProvider, startReauth, peekReauth, takeReauth,
  googleFreshness, facebookFreshness, reauthVerdict,
} from '../lib/reauth';
import {
  CLIENT_ORIGIN, SERVER_BASE,
  GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
  FACEBOOK_APP_ID, FACEBOOK_APP_SECRET,
  OAUTH_REAUTH_STRICT,
} from '../config';

const ID_COLUMN: Record<OAuthProvider, 'google_id' | 'facebook_id'> = {
  google: 'google_id',
  facebook: 'facebook_id',
};
const PROVIDER_NAME: Record<OAuthProvider, string> = { google: 'Google', facebook: 'Facebook' };
const PROVIDER_CONFIGURED: Record<OAuthProvider, boolean> = {
  google: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
  facebook: !!(FACEBOOK_APP_ID && FACEBOOK_APP_SECRET),
};

// ── Shared: find-or-create user from OAuth profile ────────────────────────────

/** Cách đăng nhập mà tài khoản đang giữ email đó dùng được; 'other' = không có cách nào ở trên. */
type ExistingLogin = 'password' | OAuthProvider | 'other';

/**
 * Email của tài khoản Google/Facebook vừa đăng nhập đã thuộc về một tài khoản khác ở đây, chưa nối
 * với tài khoản Google/Facebook này. KHÔNG tự nối theo email: ai cũng đăng ký được bằng email của
 * người khác (không có bước xác minh email), nên nếu tự nối thì kẻ đăng ký trước sẽ dùng chung tài
 * khoản với chủ email thật, vẫn vào được bằng mật khẩu của hắn. Chủ tài khoản đăng nhập bằng cách
 * họ vẫn dùng; route báo cho họ biết đó là cách nào.
 */
class EmailInUseError extends Error {
  constructor(
    readonly existingUserId: string,
    readonly existingLogin: ExistingLogin,
    /** Nhà cung cấp của lần đăng nhập vừa bị từ chối. */
    readonly attemptedProvider: OAuthProvider,
  ) {
    super('Email đã thuộc về một tài khoản khác');
  }

  /**
   * Giá trị `via` gửi cho trang đăng nhập. Tài khoản giữ email đăng nhập bằng CHÍNH nhà cung cấp
   * vừa dùng nhưng nối với một tài khoản khác bên đó (tài khoản Google/Facebook bị xoá rồi lập lại
   * cùng email, hoặc mã theo ứng dụng đã đổi): bảo "hãy chọn Google" thì người dùng làm lại đúng
   * việc vừa làm và bị từ chối mãi, nên phải báo bằng một mã riêng.
   */
  get via(): string {
    return this.existingLogin === this.attemptedProvider ? `${this.attemptedProvider}_other` : this.existingLogin;
  }
}

/** Tìm tài khoản theo mã của nhà cung cấp, chưa có thì tạo. Xuất ra để bộ thử gọi thẳng. */
export function findOrCreate(opts: {
  provider: 'google' | 'facebook';
  providerId: string;
  email: string | null;
  name: string;
  avatar: string | null;
}): any {
  const { provider, providerId, name, avatar } = opts;
  // Email nội bộ của hồ sơ quản lý không bao giờ là email thật: không dùng nó để nối tài khoản
  const email = isManagedEmail(opts.email) ? null : opts.email;
  const idCol = ID_COLUMN[provider];

  // 1. Find by provider id
  let user = db.prepare(`SELECT * FROM users WHERE ${idCol} = ?`).get(providerId) as any;
  if (user) return user;

  // 2. Email đã có tài khoản khác: từ chối, không nối (xem EmailInUseError)
  if (email) {
    const existing = db.prepare('SELECT id, password, google_id, facebook_id FROM users WHERE email = ?').get(email) as
      { id: string; password: string; google_id: string | null; facebook_id: string | null } | undefined;
    if (existing) {
      const existingLogin: ExistingLogin = hasPasswordLogin(existing.password) ? 'password'
        : existing.google_id ? 'google'
        : existing.facebook_id ? 'facebook'
        : 'other';
      throw new EmailInUseError(existing.id, existingLogin, provider);
    }
  }

  // 3. Tạo tài khoản mới. Giống đăng ký bằng email (routes/auth.ts): tài khoản mới CHƯA thuộc
  // gia đình nào và chưa có vị trí trên cây nào — sau đó họ tạo gia đình hoặc mở link mời. Riêng
  // tài khoản đầu tiên của một máy chủ còn trống là quản trị máy chủ; điều kiện nằm ngay trong câu
  // INSERT nên hai lượt đăng ký song song không cùng được quyền này.
  const id = uuidv4();
  const userEmail = email ?? `${provider}_${providerId}@oauth.internal`;
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, avatar, oauth_avatar, ${idCol}, is_server_admin)
     VALUES (?, ?, ?, ?, 'member', ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM users) THEN 0 ELSE 1 END)`
  ).run(id, name, userEmail, `__oauth_${provider}__`, avatar, avatar, providerId);

  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

// ── Xác thực lại (xem lib/reauth) ─────────────────────────────────────────────

/** Yêu cầu callback thuộc một lần xác thực lại: route callback gắn vào trước khi gọi passport. */
interface ReauthRequest extends Request {
  reauth?: PendingReauth & { nonce: string };
}

type Done = (err: unknown, user?: Express.User | false, info?: object) => void;

/**
 * Tài khoản mà lần xác thực lại này nhắm tới, nếu tài khoản Google/Facebook vừa dùng đúng là tài
 * khoản đã nối với nó. KHÔNG tạo tài khoản, không nối theo email: xác thực lại chỉ xác nhận một
 * liên kết đã có.
 */
function reauthTarget(provider: OAuthProvider, providerId: string, userId: string): { id: string } | null {
  const user = db.prepare(`SELECT id FROM users WHERE ${ID_COLUMN[provider]} = ?`).get(providerId) as
    { id: string } | undefined;
  return user && user.id === userId ? user : null;
}

/** Kết luận một lần xác thực lại từ câu trả lời của nhà cung cấp, rồi báo cho passport. */
function concludeReauth(provider: OAuthProvider, user: { id: string }, freshness: Freshness, done: Done): void {
  const failure = reauthVerdict(freshness, OAUTH_REAUTH_STRICT);
  if (failure === 'reauth_unverifiable') {
    console.warn(provider === 'google'
      ? '[oauth] Xác thực lại bị từ chối: Google không trả claim auth_time. Hãy bật "Session age claims" '
        + '(Google Auth Platform → Settings → Advanced Settings; ứng dụng phải In production và Verified).'
      : '[oauth] Xác thực lại bị từ chối: Facebook không trả auth_nonce cho token vừa cấp.');
  }
  if (failure) {
    done(null, false, { code: failure });
    return;
  }
  if (freshness === 'unknown') {
    console.warn(`[oauth] Chấp nhận xác thực lại của ${user.id} dù ${PROVIDER_NAME[provider]} không xác nhận `
      + 'người dùng vừa đăng nhập (OAUTH_REAUTH_STRICT=false).');
  }
  done(null, user);
}

// ── Passport strategies ───────────────────────────────────────────────────────

/**
 * Như GoogleStrategy, thêm tham số cho lần xác thực lại. `claims` xin Google trả `auth_time` trong
 * ID token (được ghi trong tài liệu, là thứ máy chủ kiểm). `max_age=0` là tham số chuẩn OpenID
 * Connect để ép hỏi lại mật khẩu nhưng tài liệu Google không nhắc tới: gửi kèm cho tiện người
 * dùng, KHÔNG dựa vào nó để bảo vệ.
 */
class GoogleReauthStrategy extends GoogleStrategy {
  authorizationParams(options: { reauth?: boolean }): object {
    const params = super.authorizationParams(options) as Record<string, unknown>;
    if (options.reauth) {
      params.max_age = '0';
      params.claims = JSON.stringify({ id_token: { auth_time: { essential: true } } });
    }
    return params;
  }
}

if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleReauthStrategy(
    {
      clientID: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      callbackURL: `${SERVER_BASE}/api/auth/google/callback`,
      passReqToCallback: true,
    },
    (req: Request, _at: string, _rt: string, params: GoogleCallbackParameters, profile: GoogleProfile, done: Done) => {
      try {
        const reauth = (req as ReauthRequest).reauth;
        if (reauth) {
          const target = reauthTarget('google', profile.id, reauth.userId);
          if (!target) {
            done(null, false, { code: 'reauth_wrong_account' satisfies ReauthFailure });
            return;
          }
          concludeReauth('google', target, googleFreshness(params.id_token), done);
          return;
        }
        const user = findOrCreate({
          provider: 'google',
          providerId: profile.id,
          email: profile.emails?.[0]?.value ?? null,
          name: profile.displayName,
          avatar: profile.photos?.[0]?.value ?? null,
        });
        done(null, user);
      } catch (e) { done(e as Error); }
    }
  ));
}

if (FACEBOOK_APP_ID && FACEBOOK_APP_SECRET) {
  passport.use(new FacebookStrategy(
    {
      clientID: FACEBOOK_APP_ID,
      clientSecret: FACEBOOK_APP_SECRET,
      callbackURL: `${SERVER_BASE}/api/auth/facebook/callback`,
      profileFields: ['id', 'displayName', 'photos', 'email'],
      passReqToCallback: true,
    },
    (req, accessToken, _rt, profile, done: Done) => {
      try {
        const reauth = (req as ReauthRequest).reauth;
        if (reauth) {
          const target = reauthTarget('facebook', profile.id, reauth.userId);
          if (!target) {
            done(null, false, { code: 'reauth_wrong_account' satisfies ReauthFailure });
            return;
          }
          // Không hỏi được Facebook là sự cố (done(err)), khác với "chưa xác thực lại".
          // `.catch` đứng SAU `.then` để lỗi ném trong lúc kết luận (ký token, đọc DB) cũng tới
          // được passport; callback xác thực lại tự bỏ qua nếu phản hồi đã gửi.
          facebookFreshness(accessToken, FACEBOOK_APP_ID, FACEBOOK_APP_SECRET, reauth.nonce)
            .then(freshness => concludeReauth('facebook', target, freshness, done))
            .catch((err: unknown) => done(err));
          return;
        }
        const user = findOrCreate({
          provider: 'facebook',
          providerId: profile.id,
          email: profile.emails?.[0]?.value ?? null,
          name: profile.displayName,
          avatar: profile.photos?.[0]?.value ?? null,
        });
        done(null, user);
      } catch (e) { done(e as Error); }
    }
  ));
}

passport.serializeUser((user: any, done) => done(null, user.id));
passport.deserializeUser((id: string, done) =>
  done(null, db.prepare('SELECT * FROM users WHERE id = ?').get(id) || false)
);

// ── Helper: redirect to client with JWT ──────────────────────────────────────

function oauthSuccess(req: Request, res: Response) {
  const user = req.user as any;
  if (!user) return res.redirect(`${CLIENT_ORIGIN}/login?error=oauth_failed`);
  // Như đăng nhập bằng mật khẩu: token ghim gia đình mặc định của người này (không có thì thôi)
  const token = signJWT(user.id, undefined, undefined, defaultFamilyOf(user.id)?.familyId ?? null);
  res.redirect(`${CLIENT_ORIGIN}/auth/callback?token=${encodeURIComponent(token)}`);
}

function oauthFail(_req: Request, res: Response) {
  res.redirect(`${CLIENT_ORIGIN}/login?error=oauth_failed`);
}

// Lỗi trong lúc xử lý (đổi mã lấy token hỏng, nhà cung cấp trả lỗi, tạo/tìm tài khoản ném lỗi):
// passport gọi next(err) chứ không dùng failureRedirect. Trình duyệt lúc này đang điều hướng cả
// trang, nên nếu để trình xử lý lỗi chung trả JSON thì người dùng kẹt ở một trang chỉ có chữ.
// Ghi log rồi đưa về trang đăng nhập như các lần đăng nhập không thành khác.
// Gắn làm handler CUỐI của từng route OAuth, không dùng router.use: router này mount chung đường
// dẫn /api/auth với các route JSON, lỗi của chúng không được biến thành chuyển hướng.
function oauthError(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) { next(err); return; }
  if (err instanceof EmailInUseError) {
    // Không phải sự cố: người dùng cần biết phải đăng nhập bằng cách nào. Chỉ đưa mã lên địa chỉ,
    // không đưa email.
    console.log(`[oauth] Từ chối nối theo email: lần đăng nhập bằng ${err.attemptedProvider} mang email của tài khoản `
      + `${err.existingUserId} (tài khoản đó đăng nhập bằng ${err.existingLogin}`
      + `${err.existingLogin === err.attemptedProvider ? ', nối với một tài khoản KHÁC bên nhà cung cấp này' : ''})`);
    res.redirect(`${CLIENT_ORIGIN}/login?error=email_in_use&via=${err.via}`);
    return;
  }
  console.error(`[oauth] Đăng nhập qua mạng xã hội gặp lỗi (${req.method} ${req.path})`, err);
  oauthFail(req, res);
}

const notConfigured = (name: string) =>
  (_req: Request, res: Response) =>
    res.status(503).json({ error: `${name} OAuth chưa được cấu hình` });

// ── Xác thực lại: các bước qua trình duyệt ───────────────────────────────────

/** Xác thực lại không thành: về trang trung gian của client, phiên đăng nhập cũ vẫn giữ nguyên. */
function reauthFail(res: Response, code: ReauthFailure) {
  res.redirect(`${CLIENT_ORIGIN}/auth/callback?reauth_error=${code}`);
}

function reauthError(err: unknown, req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) { next(err); return; }
  console.error(`[oauth] Xác thực lại gặp lỗi (${req.method} ${req.path})`, err);
  reauthFail(res, 'reauth_failed');
}

const isReauthFailure = (value: unknown): value is ReauthFailure =>
  typeof value === 'string' && value.startsWith('reauth_');

/**
 * Bước 2: trình duyệt mở trang này với mã do POST /reauth/start cấp, máy chủ chuyển sang nhà cung
 * cấp. Mã đi theo làm `state` để callback nhận ra đây là xác thực lại.
 */
function reauthRedirect(provider: OAuthProvider, options: object) {
  return (req: Request, res: Response, next: NextFunction) => {
    const nonce = req.query.state;
    const entry = peekReauth(nonce);
    if (!entry || entry.provider !== provider) { reauthFail(res, 'reauth_expired'); return; }
    const linked = db.prepare(`SELECT ${ID_COLUMN[provider]} AS pid FROM users WHERE id = ?`).get(entry.userId) as
      { pid: string | null } | undefined;
    if (!linked?.pid) { reauthFail(res, 'reauth_expired'); return; }
    (passport.authenticate(provider, {
      ...options,
      state: nonce as string,
      session: false,
      // Riêng cho từng nhà cung cấp, bên kia bỏ qua (xem authorizationParams của mỗi strategy)
      reauth: true, loginHint: linked.pid,                          // Google
      authType: 'reauthenticate', authNonce: nonce as string,       // Facebook
    } as passport.AuthenticateOptions) as (req: Request, res: Response, next: NextFunction) => void)(req, res, next);
  };
}

/**
 * Callback của nhà cung cấp, dùng chung địa chỉ cho đăng nhập và xác thực lại (địa chỉ callback
 * phải đăng ký với nhà cung cấp nên không thêm cái mới). Đăng nhập thường không gửi `state`; có
 * `state` nghĩa là xác thực lại, và mã lạ / hết hạn thì TỪ CHỐI chứ không rơi về đăng nhập thường.
 */
function providerCallback(provider: OAuthProvider) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.query.state === undefined) {
      passport.authenticate(provider, { failureRedirect: `${CLIENT_ORIGIN}/login?error=oauth_failed` })(req, res, next);
      return;
    }
    const nonce = req.query.state;
    const entry = takeReauth(nonce); // tiêu thụ ngay: mỗi mã chỉ đổi được một lần, kể cả khi hỏng
    if (!entry || entry.provider !== provider) { reauthFail(res, 'reauth_expired'); return; }
    // Không có mã cấp quyền lẫn lỗi: passport sẽ coi là bắt đầu một lần đăng nhập mới
    if (typeof req.query.code !== 'string' && req.query.error === undefined) { reauthFail(res, 'reauth_failed'); return; }
    (req as ReauthRequest).reauth = { ...entry, nonce: nonce as string };

    (passport.authenticate(provider, { session: false },
      (err: unknown, user: { id: string } | false, info: { code?: unknown } | undefined) => {
        if (res.headersSent) return;
        if (err) {
          console.error(`[oauth] Xác thực lại với ${PROVIDER_NAME[provider]} gặp lỗi`, err);
          reauthFail(res, 'reauth_failed');
          return;
        }
        if (!user) {
          reauthFail(res, isReauthFailure(info?.code) ? info.code : 'reauth_failed');
          return;
        }
        console.log(`[auth] ${user.id} đã xác thực lại với ${PROVIDER_NAME[provider]}`);
        // Mở lại đúng gia đình mà phiên xin xác thực lại đang mở (ghi lúc /reauth/start)
        const token = signJWT(user.id, undefined, Date.now() / 1000, entry.familyId);
        res.redirect(`${CLIENT_ORIGIN}/auth/callback?token=${encodeURIComponent(token)}&reauth=1`);
      }) as (req: Request, res: Response, next: NextFunction) => void)(req, res, next);
  };
}

// Bắt đầu xác thực lại chỉ tạo một mã chờ; giới hạn để một phiên không gọi dồn dập.
const reauthStartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthRequest).userId as string,
  message: { error: 'Quá nhiều lần thử, vui lòng thử lại sau ít phút' },
});

// ── Router ────────────────────────────────────────────────────────────────────

const router = Router();

// POST /auth/reauth/start — bước 1 của xác thực lại: phiên đang đăng nhập xin một mã, rồi trình
// duyệt mở địa chỉ trả về. Phải gọi bằng JWT vì bước sau là điều hướng cả trang, không mang được
// header Authorization.
router.post('/reauth/start', verifyJWT, reauthStartLimiter, (req: AuthRequest, res: Response): void => {
  const provider: unknown = req.body?.provider;
  if (!isOAuthProvider(provider)) {
    res.status(400).json({ error: 'Nhà cung cấp không hợp lệ' });
    return;
  }
  if (!PROVIDER_CONFIGURED[provider]) {
    res.status(503).json({ error: `${PROVIDER_NAME[provider]} OAuth chưa được cấu hình` });
    return;
  }
  const row = db.prepare(`SELECT password, ${ID_COLUMN[provider]} AS pid FROM users WHERE id = ?`).get(req.userId) as
    { password: string; pid: string | null } | undefined;
  if (!row) {
    res.status(404).json({ error: 'Không tìm thấy người dùng' });
    return;
  }
  if (hasPasswordLogin(row.password)) {
    res.status(400).json({ error: 'Tài khoản của bạn có mật khẩu: hãy xác nhận bằng mật khẩu' });
    return;
  }
  if (!row.pid) {
    res.status(400).json({ error: `Tài khoản của bạn chưa nối với ${PROVIDER_NAME[provider]}` });
    return;
  }
  const nonce = startReauth(req.userId as string, provider, pinnedFamilyOf(req));
  res.json({ url: `${SERVER_BASE}/api/auth/${provider}/reauth?state=${nonce}` });
});

// Google
if (PROVIDER_CONFIGURED.google) {
  router.get('/google',
    passport.authenticate('google', { scope: ['profile', 'email'] }),
    oauthError
  );
  router.get('/google/reauth', reauthRedirect('google', { scope: ['profile', 'email'] }), reauthError);
  router.get('/google/callback', providerCallback('google'), oauthSuccess, oauthError);
} else {
  router.get('/google', notConfigured('Google'));
  router.get('/google/reauth', notConfigured('Google'));
  router.get('/google/callback', notConfigured('Google'));
}

// Facebook
if (PROVIDER_CONFIGURED.facebook) {
  router.get('/facebook',
    passport.authenticate('facebook', { scope: ['email'] }),
    oauthError
  );
  router.get('/facebook/reauth', reauthRedirect('facebook', { scope: ['email'] }), reauthError);
  router.get('/facebook/callback', providerCallback('facebook'), oauthSuccess, oauthError);
} else {
  router.get('/facebook', notConfigured('Facebook'));
  router.get('/facebook/reauth', notConfigured('Facebook'));
  router.get('/facebook/callback', notConfigured('Facebook'));
}

export { passport };
export default router;

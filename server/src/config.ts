import dotenv from 'dotenv';
import path from 'path';

// Tìm .env ở thư mục gốc của project.
// Dev:  __dirname = server/src/   → ../../.env = project root
// Prod: __dirname = server/dist/  → ../../.env = project root (WORKDIR /app)
dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
      `Copy server/.env.example to server/.env and set a strong value.`
    );
  }
  return value;
}

export const JWT_SECRET       = required('JWT_SECRET');
export const PORT             = Number(process.env.PORT) || 5109;
export const CLIENT_ORIGIN    = process.env.CLIENT_ORIGIN || 'http://localhost:5101';
export const JWT_EXPIRES_IN   = process.env.JWT_EXPIRES_IN || '30d';
export const SERVER_BASE      = process.env.SERVER_BASE || `http://localhost:${PORT}`;
export const SESSION_SECRET   = process.env.SESSION_SECRET || JWT_SECRET;

// Số lớp reverse proxy đứng trước server (Express "trust proxy").
// Bỏ trống / 0 = không tin header X-Forwarded-For (chạy dev trực tiếp).
// Production qua Coolify là 2 (Traefik → nginx → server). Đặt lớn hơn số lớp
// thật thì người dùng giả mạo được IP, nên chỉ nhận số nguyên, không nhận "true".
function parseTrustProxy(raw: string | undefined): number | false {
  if (!raw) return false;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 10) {
    throw new Error(`TRUST_PROXY phải là số nguyên từ 0 đến 10, nhận được: "${raw}"`);
  }
  return n === 0 ? false : n;
}
export const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);

// OAuth — optional; features are disabled if keys are missing
export const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || '';
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
export const FACEBOOK_APP_ID      = process.env.FACEBOOK_APP_ID      || '';
export const FACEBOOK_APP_SECRET  = process.env.FACEBOOK_APP_SECRET  || '';

// Xác thực lại với Google/Facebook trước thao tác nhạy cảm của quản trị viên không có mật khẩu
// (xem lib/reauth). Mặc định CHẶT: nhà cung cấp phải xác nhận người dùng vừa đăng nhập, không có
// bằng chứng thì từ chối. Đặt OAUTH_REAUTH_STRICT=false để chấp nhận một vòng đăng nhập lại không
// có bằng chứng — chỉ dùng tạm khi ứng dụng Google chưa bật được "Session age claims", vì khi đó
// người ngồi vào máy còn phiên Google/Facebook sẽ vượt qua được bước xác nhận.
function parseBoolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`${name} phải là true hoặc false, nhận được: "${raw}"`);
}
export const OAUTH_REAUTH_STRICT = parseBoolean('OAUTH_REAUTH_STRICT', true);

// Sao lưu SQLite hằng ngày vào data/backups/ (xem lib/backup): số bản giữ lại. 0 = tắt.
function parseBackupKeep(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 7;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 365) {
    throw new Error(`DB_BACKUP_KEEP phải là số nguyên từ 0 đến 365, nhận được: "${raw}"`);
  }
  return n;
}
export const DB_BACKUP_KEEP = parseBackupKeep(process.env.DB_BACKUP_KEEP);

// Garage (S3-compatible) — optional; if set, images are stored in Garage instead of local disk
export const GARAGE_ENDPOINT   = process.env.GARAGE_ENDPOINT   || '';
export const GARAGE_REGION     = process.env.GARAGE_REGION     || 'garage';
export const GARAGE_KEY_ID     = process.env.GARAGE_KEY_ID     || '';
export const GARAGE_SECRET_KEY = process.env.GARAGE_SECRET_KEY || '';
export const GARAGE_BUCKET     = process.env.GARAGE_BUCKET     || '';
// Public URL prefix cho object: ví dụ http://localhost:3902/giapha
// Mặc định dùng GARAGE_ENDPOINT/GARAGE_BUCKET (path-style S3 URL)
export const GARAGE_PUBLIC_URL = process.env.GARAGE_PUBLIC_URL || '';

export const garageEnabled =
  !!(GARAGE_ENDPOINT && GARAGE_KEY_ID && GARAGE_SECRET_KEY && GARAGE_BUCKET);

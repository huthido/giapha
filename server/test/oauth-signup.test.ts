import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startServer, testEnv, call, register, forgeToken, freshIp, Actor, TestServer } from './helpers/harness';

// Tài khoản mới tạo qua Google / Facebook. Không gọi được nhà cung cấp thật trong bộ thử, nên gọi
// thẳng hàm tạo tài khoản của routes/oauth.ts (nạp ngay trong tiến trình thử, trỏ vào DB của
// server thử) rồi kiểm qua SERVER THẬT rằng tài khoản đó chưa thuộc gia đình nào.

interface OAuthUser { id: string; email: string; role: string; is_server_admin: number; token_version: number }
type FindOrCreate = (opts: {
  provider: 'google' | 'facebook'; providerId: string; email: string | null; name: string; avatar: string | null;
}) => OAuthUser;

const SRC = path.resolve(__dirname, '..', 'src');
let server: TestServer;
let previousCwd: string;
let closeDb: () => void = () => {};
let findOrCreate: FindOrCreate;
let count: (sql: string, ...params: unknown[]) => number;

const sessionOf = (user: OAuthUser): Actor => ({ token: forgeToken({ userId: user.id, tv: user.token_version }), ip: freshIp() });

before(async () => {
  server = await startServer();
  previousCwd = process.cwd();
  for (const [key, value] of Object.entries(testEnv(0))) {
    if (value !== undefined) process.env[key] = value;
  }
  process.chdir(server.dir);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = <T>(file: string): T => require(path.join(SRC, file)) as T;
  const db = load<{ default: { close(): void; prepare(sql: string): { get(...p: unknown[]): unknown } } }>('db/database').default;
  closeDb = () => db.close();
  count = (sql, ...params) => (db.prepare(sql).get(...params) as { n: number }).n;
  findOrCreate = load<{ findOrCreate: FindOrCreate }>('routes/oauth').findOrCreate;
});
after(async () => {
  closeDb();
  if (previousCwd) process.chdir(previousCwd);
  await server?.stop();
});

test('tài khoản Google đầu tiên của máy chủ trống: quản trị máy chủ, chưa có gia đình, chưa có chỗ trên cây', async () => {
  const first = findOrCreate({ provider: 'google', providerId: 'g-1', email: 'dau@example.test', name: 'Người Đầu', avatar: null });
  assert.equal(first.is_server_admin, 1);
  assert.equal(first.role, 'member');
  assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?', first.id), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM family_nodes WHERE user_id = ?', first.id), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM families'), 0);

  const me = await call(server, 'GET', '/api/auth/me', { as: sessionOf(first) });
  assert.equal(me.status, 200, me.text);
  assert.equal(me.body.family_id, null);
  assert.deepEqual(me.body.families, []);
  assert.equal(me.body.is_server_admin, 1);
  const feed = await call(server, 'GET', '/api/posts', { as: sessionOf(first) });
  assert.equal(feed.status, 403);
  assert.equal(feed.body.code, 'family_required');
});

test('tài khoản sau đó (Facebook, không có email): không có quyền gì, không thấy gì của gia đình đã có', async () => {
  const founder = await register(server, 'Chủ Nhà');
  const created = await call(server, 'POST', '/api/families', { as: founder, body: { name: 'Nhà Đã Có' } });
  assert.equal(created.status, 201, created.text);

  const second = findOrCreate({ provider: 'facebook', providerId: 'f-2', email: null, name: 'Người Sau', avatar: null });
  assert.equal(second.is_server_admin, 0);
  assert.equal(second.email, 'facebook_f-2@oauth.internal');
  assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?', second.id), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM family_nodes WHERE user_id = ?', second.id), 0);

  const me = await call(server, 'GET', '/api/auth/me', { as: sessionOf(second) });
  assert.equal(me.body.family_id, null);
  assert.deepEqual(me.body.families, []);
  for (const route of ['/api/users', '/api/posts', '/api/family/tree']) {
    const res = await call(server, 'GET', route, { as: sessionOf(second) });
    assert.equal(res.status, 403, `GET ${route}: ${res.text}`);
    assert.equal(res.text.includes('Chủ Nhà') || res.text.includes('Nhà Đã Có'), false);
  }

  // rồi tự tạo gia đình của mình như mọi tài khoản mới
  const own = await call(server, 'POST', '/api/families', { as: sessionOf(second), body: { name: 'Nhà Người Sau' } });
  assert.equal(own.status, 201, own.text);
  assert.equal(own.body.role, 'admin');
});

test('đăng nhập lại bằng cùng tài khoản Google: đúng tài khoản cũ, không tạo thêm', () => {
  const users = count('SELECT COUNT(*) AS n FROM users');
  const again = findOrCreate({ provider: 'google', providerId: 'g-1', email: 'khac@example.test', name: 'Tên Khác', avatar: null });
  assert.equal(again.email, 'dau@example.test');
  assert.equal(count('SELECT COUNT(*) AS n FROM users'), users);
});

test('email đã có tài khoản khác: từ chối, không nối và không tạo tài khoản', async () => {
  const owner = await register(server, 'Chủ Email');
  const users = count('SELECT COUNT(*) AS n FROM users');
  assert.throws(
    () => findOrCreate({ provider: 'google', providerId: 'g-la', email: owner.email, name: 'Kẻ Lạ', avatar: null }),
    (err: Error) => err.constructor.name === 'EmailInUseError',
  );
  assert.equal(count('SELECT COUNT(*) AS n FROM users'), users);
  assert.equal(count('SELECT COUNT(*) AS n FROM users WHERE google_id = ?', 'g-la'), 0);
});

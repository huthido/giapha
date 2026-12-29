import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, call, register, connectSocket, TestServer } from './helpers/harness';

// Phép thử khói: bộ thử dựng được server thật, và các đường cơ bản (đăng ký, đăng nhập, hỏi phiên,
// socket) còn chạy. Không khẳng định gì về phân quyền: phần đó nằm ở các file thử riêng.

let server: TestServer;

before(async () => { server = await startServer(); });
after(async () => { await server?.stop(); });

test('server thử trả lời /api/health và dùng thư mục tạm riêng', async () => {
  const res = await call(server, 'GET', '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  const db = server.openDb();
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
    assert.equal(typeof row.n, 'number');
  } finally {
    db.close();
  }
});

test('đăng ký, đăng nhập và hỏi phiên', async () => {
  const an = await register(server, 'An Thử');

  const me = await call(server, 'GET', '/api/auth/me', { as: an });
  assert.equal(me.status, 200, me.text);
  assert.equal(me.body.id, an.id);
  assert.equal(me.body.email, an.email);
  assert.equal('password' in me.body, false);

  const login = await call(server, 'POST', '/api/auth/login', {
    body: { email: an.email, password: an.password },
    headers: { 'X-Forwarded-For': an.ip },
  });
  assert.equal(login.status, 200, login.text);
  assert.equal(login.body.user.id, an.id);
  assert.equal(typeof login.body.token, 'string');

  const wrong = await call(server, 'POST', '/api/auth/login', {
    body: { email: an.email, password: 'sai-mat-khau' },
    headers: { 'X-Forwarded-For': an.ip },
  });
  assert.equal(wrong.status, 401);
});

test('yêu cầu không có token bị từ chối', async () => {
  const res = await call(server, 'GET', '/api/auth/me');
  assert.equal(res.status, 401);
});

test('socket: token hợp lệ nối được, token sai bị từ chối', async () => {
  const binh = await register(server, 'Bình Thử');
  const ok = await connectSocket(server, binh);
  try {
    assert.equal(ok.socket.connected, true);
  } finally {
    ok.close();
  }
  await assert.rejects(
    connectSocket(server, { token: 'khong-phai-token', ip: binh.ip }),
    /Socket bị từ chối/,
  );
});

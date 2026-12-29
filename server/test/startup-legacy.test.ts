import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, call, forgeToken, freshIp, Actor, TestServer } from './helpers/harness';
import { buildLegacyDb, dumpDb, DETACHED_IDS, MEMBER_IDS } from './helpers/legacy';
import { PRE_MIGRATION_BACKUP_PREFIX, SCHEMA_VERSION_FAMILIES } from '../src/db/migrate-families';
import { familyGuardNames } from '../src/db/family-guards';

// SERVER THẬT khởi động trên một DB kiểu cũ có dữ liệu (như lần Redeploy đầu tiên trên production):
// db/database.ts tự chạy schema, các migration cũ, rồi tách gia đình. Phần đúng / sai của chính
// migration được thử kỹ ở migration.test.ts; ở đây thử việc nó được NỐI vào lúc khởi động và
// người cũ dùng tiếp được ngay.

let server: TestServer;
/** Người đang đăng nhập từ trước khi deploy: token chưa có gia đình (`fid`). */
const oldSession = (userId: string, tv = 0): Actor => ({ token: forgeToken({ userId, tv }), ip: freshIp() });

const backups = (): string[] => {
  const dir = path.join(server.dir, 'data', 'backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith(PRE_MIGRATION_BACKUP_PREFIX)) : [];
};
const dump = (): Record<string, unknown> => {
  const db = server.openDb();
  try { return dumpDb(db); } finally { db.close(); }
};

before(async () => { server = await startServer(dir => { buildLegacyDb(dir); }); });
after(async () => { await server?.stop(); });

test('khởi động trên DB kiểu cũ: gom vào đúng một gia đình, có bản chép DB từ trước khi tách', () => {
  const db = server.openDb();
  try {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION_FAMILIES);
    assert.deepEqual(db.prepare('SELECT name, created_by FROM families').all(), [{ name: 'Gia đình Ông Cả', created_by: 'admin1' }]);
    const members = (db.prepare('SELECT user_id FROM family_members ORDER BY user_id').all() as { user_id: string }[]).map(m => m.user_id);
    assert.deepEqual(members, [...MEMBER_IDS].sort());
    const triggers = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as { name: string }[]).map(t => t.name));
    for (const name of familyGuardNames()) assert.ok(triggers.has(name), `thiếu trigger chặn ${name}`);
  } finally {
    db.close();
  }
  const copies = backups();
  assert.equal(copies.length, 1, 'phải có đúng một bản chép DB trước khi tách');
  assert.ok(fs.statSync(path.join(server.dir, 'data', 'backups', copies[0])).size > 0);
  assert.match(server.output(), /\[migration\] Đã gom dữ liệu cũ vào gia đình "Gia đình Ông Cả"/);
});

test('tài khoản có mật khẩu mà người khác có thể từng biết được đánh dấu lúc thêm cột', () => {
  const db = server.openDb();
  try {
    const marked = (db.prepare('SELECT id FROM users WHERE password_known_by_other = 1 ORDER BY id').all() as { id: string }[]).map(u => u.id);
    // da_nhan: hồ sơ do admin1 tạo, đã có mật khẩu thật. admin1: token_version 3, tức mật khẩu đã
    // từng được đổi hoặc đặt lại mà không còn biết bởi ai. Hồ sơ chưa có đăng nhập (mật khẩu
    // rỗng), tài khoản Google/Facebook và tài khoản tự đăng ký chưa đổi mật khẩu lần nào thì không.
    assert.deepEqual(marked, ['admin1', 'da_nhan']);
  } finally {
    db.close();
  }
});

test('người đang đăng nhập từ trước (token chưa có gia đình) dùng tiếp được và thấy dữ liệu cũ', async () => {
  const con = oldSession('con');
  const me = await call(server, 'GET', '/api/auth/me', { as: con });
  assert.equal(me.status, 200, me.text);
  assert.equal(me.body.family_name, 'Gia đình Ông Cả');
  assert.equal(me.body.role, 'member');
  assert.equal(me.body.is_server_admin, 0);

  const admin = await call(server, 'GET', '/api/auth/me', { as: oldSession('admin1', 3) });
  assert.equal(admin.body.role, 'admin');
  assert.equal(admin.body.is_server_admin, 1);

  const feed = await call(server, 'GET', '/api/posts', { as: con });
  assert.equal(feed.status, 200, feed.text);
  assert.ok(feed.text.includes('Bài của ông Cả') && feed.text.includes('Bài của người lạ'), 'bảng tin phải còn đủ bài cũ');

  const tree = await call(server, 'GET', '/api/family/tree', { as: con });
  assert.equal(tree.status, 200, tree.text);
  // Cây chỉ vẽ những người nối được tới người xem; ai trên đó cũng phải còn là thành viên
  const onTree = (tree.body.nodes as { user_id: string }[]).map(n => n.user_id);
  for (const id of ['con', 'admin1', 'vo', 'managed1']) assert.ok(onTree.includes(id), `cây thiếu ${id}`);
  assert.deepEqual(onTree.filter(id => !MEMBER_IDS.includes(id)), [], 'cây có người không còn là thành viên');

  assert.equal((await call(server, 'GET', `/uploads/p1.webp?t=${con.token}`)).status, 200);
});

test('tài khoản chưa nối cây: còn đăng nhập được, chưa thuộc gia đình nào, không đọc được gì', async () => {
  for (const id of DETACHED_IDS) {
    const stranger = oldSession(id);
    const me = await call(server, 'GET', '/api/auth/me', { as: stranger });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.body.family_id, null);
    assert.deepEqual(me.body.families, []);
    for (const route of ['/api/posts', '/api/family/tree', '/api/users', '/api/albums', '/api/conversations']) {
      const res = await call(server, 'GET', route, { as: stranger });
      assert.equal(res.status, 403, `${id} GET ${route}: ${res.text}`);
      assert.equal(res.body.code, 'family_required');
    }
    assert.equal((await call(server, 'GET', `/uploads/p1.webp?t=${stranger.token}`)).status, 404);
  }
  assert.equal((await call(server, 'GET', '/uploads/p1.webp')).status, 401);
});

test('khởi động lại: không đổi một dòng nào, không chép thêm bản nào', async () => {
  const beforeRestart = dump();
  const migratedLines = () => server.output().split('\n').filter(l => l.includes('[migration] Đã gom dữ liệu cũ')).length;
  assert.equal(migratedLines(), 1);
  await server.restart();
  assert.deepEqual(dump(), beforeRestart);
  assert.equal(backups().length, 1);
  assert.equal(migratedLines(), 1, 'lần khởi động thứ hai không được tách gia đình lần nữa');
  assert.equal((await call(server, 'GET', '/api/posts', { as: oldSession('con') })).status, 200);
});

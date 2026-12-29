import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import {
  startServer, register, joinByInvite, switchFamily, call, writeDb, connectSocket, settle, TestServer, Registered,
} from './helpers/harness';
import {
  buildWorld, expectStatus, assertNoLeak, expectFamilyUntouched, peopleOf, World, A_MARK, B_MARK,
} from './helpers/world';

// Quản trị gia đình (đổi tên) và quản trị MÁY CHỦ (danh sách gia đình, xoá cả một gia đình).

let server: TestServer;
let w: World;
/** Tài khoản đầu tiên của máy chủ = quản trị máy chủ; không thuộc gia đình nào. */
let root: Registered;
let png: Buffer;

const one = <T>(sql: string, ...params: unknown[]): T => {
  const db = server.openDb();
  try { return db.prepare(sql).get(...params) as T; } finally { db.close(); }
};
const count = (table: string, familyId: string): number =>
  one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE family_id = ?`, familyId).n;

function imageForm(field: string): FormData {
  const form = new FormData();
  form.append(field, new Blob([new Uint8Array(png)], { type: 'image/png' }), 'anh.png');
  return form;
}

before(async () => {
  png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3344cc' } }).png().toBuffer();
  server = await startServer();
  root = await register(server, 'Quản Trị Máy Chủ');
  w = await buildWorld(server);
});
after(async () => { await server?.stop(); });

describe('gia đình của tôi', () => {
  test('tạo gia đình qua API: người tạo là admin, token trả về mở đúng gia đình đó', async () => {
    const mine = await expectStatus(server, 200, 'GET', '/api/families', { as: w.outsider });
    assert.deepEqual(mine.body, []);
    await expectStatus(server, 400, 'POST', '/api/families', { as: w.outsider, body: { name: '   ' } });
    await expectStatus(server, 400, 'POST', '/api/families', { as: w.outsider, body: { name: 'x'.repeat(200) } });
    await expectStatus(server, 401, 'POST', '/api/families', { body: { name: 'Không đăng nhập' } });

    const created = await expectStatus(server, 201, 'POST', '/api/families', { as: w.outsider, body: { name: '  Nhà   Mới  ' } });
    assert.equal(created.body.family_name, 'Nhà Mới');
    assert.equal(created.body.role, 'admin');
    const founder = { ...w.outsider, token: created.body.token as string };
    const me = await expectStatus(server, 200, 'GET', '/api/auth/me', { as: founder });
    assert.equal(me.body.family_id, created.body.family_id);
    const tree = await expectStatus(server, 200, 'GET', '/api/family/tree', { as: founder });
    assert.deepEqual(tree.body.nodes.map((n: { user_id: string }) => n.user_id), [w.outsider.id]);
    assertNoLeak(tree, [A_MARK, B_MARK], 'cây của gia đình mới tạo');
    const list = await expectStatus(server, 200, 'GET', '/api/families', { as: w.bothInA });
    assert.deepEqual(list.body.map((f: { id: string }) => f.id).sort(), [w.A.family.id, w.B.family.id].sort());
  });

  test('đổi tên: chỉ admin của gia đình đang mở, và chỉ gia đình đó đổi', async () => {
    await expectStatus(server, 403, 'PUT', '/api/families/current', { as: w.A.member, body: { name: 'Tên trộm' } });
    await expectStatus(server, 403, 'PUT', '/api/families/current', { as: root, body: { name: 'Tên trộm' } });
    await expectStatus(server, 400, 'PUT', '/api/families/current', { as: w.A.admin, body: { name: '' } });
    const inA = await connectSocket(server, w.A.member);
    const inB = await connectSocket(server, w.B.member);
    try {
      await expectFamilyUntouched(server, w.B.family.id, async () => {
        const renamed = await expectStatus(server, 200, 'PUT', '/api/families/current', {
          as: w.A.admin, body: { name: `Họ Nguyễn ${A_MARK}`, id: w.B.family.id, family_id: w.B.family.id },
        });
        assert.deepEqual(renamed.body, { id: w.A.family.id, name: `Họ Nguyễn ${A_MARK}` });
      });
      // tên mới được báo ngay cho người đang mở gia đình đó, và chỉ cho họ
      assert.deepEqual(await inA.waitFor('family:renamed'), [{ id: w.A.family.id, name: `Họ Nguyễn ${A_MARK}` }]);
      await settle();
      assert.deepEqual(inB.received('family:renamed'), []);
    } finally {
      inA.close();
      inB.close();
    }
    const me = await expectStatus(server, 200, 'GET', '/api/auth/me', { as: w.A.member });
    assert.equal(me.body.family_name, `Họ Nguyễn ${A_MARK}`);
    assert.equal(one<{ name: string }>('SELECT name FROM families WHERE id = ?', w.B.family.id).name, w.B.family.name);
  });
});

describe('xoá tài khoản trong một gia đình', () => {
  test('hội thoại của người bị xoá ở lại nếu còn người khác trong đó, kể cả khi họ đã bị gỡ khỏi gia đình', async () => {
    const leaver = await joinByInvite(server, w.A.admin, await register(server, 'Người Sắp Bị Gỡ'));
    const doomed = await joinByInvite(server, w.A.admin, await register(server, 'Người Sắp Bị Xoá'));
    const group = await expectStatus(server, 201, 'POST', '/api/conversations', {
      as: doomed, body: { type: 'group', name: 'Nhóm của người sắp bị xoá', memberIds: [leaver.id] },
    });
    const kept = await expectStatus(server, 201, 'POST', `/api/conversations/${group.body.id}/messages`, {
      as: leaver, body: { content: `Lời nhắn để lại ${A_MARK}` },
    });
    await expectStatus(server, 200, 'DELETE', `/api/users/${leaver.id}/membership`, { as: w.A.admin });
    await expectStatus(server, 200, 'DELETE', `/api/users/${doomed.id}`, { as: w.A.admin, body: { admin_password: w.A.admin.password } });

    const conv = one<{ created_by: string } | undefined>('SELECT created_by FROM conversations WHERE id = ?', group.body.id);
    assert.equal(conv?.created_by, w.A.admin.id, 'hội thoại bị xoá dây chuyền theo người tạo');
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE id = ?', kept.body.id).n, 1);
  });

  test('bị từ chối trước khi so mật khẩu thì không tính vào hạn mức đoán mật khẩu', async () => {
    // người ở cả hai nhà: admin B không xoá, không đặt lại mật khẩu được — thử quá hạn mức 10 lần
    for (let i = 0; i < 7; i++) {
      await expectStatus(server, 409, 'DELETE', `/api/users/${w.bothInB.id}`, { as: w.B.admin, body: { admin_password: w.B.admin.password } });
      await expectStatus(server, 409, 'POST', '/api/auth/reset-password', {
        as: w.B.admin, body: { user_id: w.bothInB.id, new_password: 'mat-khau-moi-123', admin_password: w.B.admin.password },
      });
    }
    // thao tác hợp lệ vẫn làm được (không bị 429)
    await expectStatus(server, 200, 'POST', '/api/auth/reset-password', {
      as: w.B.admin, body: { user_id: w.B.other.id, new_password: 'mat-khau-moi-123', admin_password: w.B.admin.password },
    });
    // còn đoán sai mật khẩu thật thì vẫn bị chặn sau 10 lần
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await call(server, 'POST', '/api/auth/reset-password', {
        as: w.B.admin, body: { user_id: w.B.other.id, new_password: 'mat-khau-moi-456', admin_password: 'doan-sai' },
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(400), 429]);
  });
});

describe('quản trị máy chủ', () => {
  test('chỉ quản trị máy chủ xem được danh sách; danh sách chỉ có tên, số thành viên, ngày tạo', async () => {
    for (const actor of [w.A.admin, w.B.admin, w.A.member, w.bothInA]) {
      await expectStatus(server, 403, 'GET', '/api/server-admin/families', { as: actor });
      await expectStatus(server, 403, 'DELETE', `/api/server-admin/families/${w.B.family.id}`, {
        as: actor, body: { confirm_name: w.B.family.name, admin_password: actor.password },
      });
    }
    await expectStatus(server, 401, 'GET', '/api/server-admin/families');

    const list = await expectStatus(server, 200, 'GET', '/api/server-admin/families', { as: root });
    const b = list.body.find((f: { id: string }) => f.id === w.B.family.id);
    assert.deepEqual(Object.keys(b).sort(), ['created_at', 'id', 'member_count', 'name']);
    assert.equal(b.member_count, count('family_members', w.B.family.id));
    // không lộ ai là thành viên
    assertNoLeak(list, [...peopleOf(w.A), ...peopleOf(w.B)], 'danh sách gia đình của quản trị máy chủ');
  });

  test('quản trị máy chủ không đọc được nội dung của gia đình nào', async () => {
    for (const route of ['/api/posts', '/api/family/tree', '/api/users', '/api/albums', '/api/events', '/api/conversations', '/api/notifications']) {
      const res = await expectStatus(server, 403, 'GET', route, { as: root });
      assert.equal(res.body.code, 'family_required');
      assertNoLeak(res, [A_MARK, B_MARK], `quản trị máy chủ GET ${route}`);
    }
    const byId = await expectStatus(server, 403, 'GET', `/api/users/${w.B.member.id}`, { as: root });
    assertNoLeak(byId, [A_MARK, B_MARK], 'quản trị máy chủ GET /api/users/:id');
  });

  test('admin một gia đình không xoá, không đặt lại mật khẩu được tài khoản quản trị máy chủ', async () => {
    const rootInA = await joinByInvite(server, w.A.admin, root);
    await expectStatus(server, 409, 'DELETE', `/api/users/${root.id}`, { as: w.A.admin, body: { admin_password: w.A.admin.password } });
    await expectStatus(server, 409, 'POST', '/api/auth/reset-password', {
      as: w.A.admin, body: { user_id: root.id, new_password: 'mat-khau-moi-123', admin_password: w.A.admin.password },
    });
    const login = await call(server, 'POST', '/api/auth/login', {
      body: { email: root.email, password: root.password }, headers: { 'X-Forwarded-For': root.ip },
    });
    assert.equal(login.status, 200, 'mật khẩu của quản trị máy chủ đã bị đổi');
    // gỡ khỏi gia đình thì được, và quyền máy chủ còn nguyên
    await expectStatus(server, 200, 'DELETE', `/api/users/${root.id}/membership`, { as: w.A.admin });
    await expectStatus(server, 200, 'GET', '/api/server-admin/families', { as: rootInA });
  });

  test('xoá một gia đình: phải gõ đúng tên và đúng mật khẩu; xoá sạch gia đình đó, không đụng gia đình khác', async () => {
    // B có: bài viết kèm ảnh, hồ sơ người thân không có đăng nhập, ảnh đại diện của một thành viên
    const form = imageForm('media');
    form.append('content', `Bài sẽ bị xoá ${B_MARK}`);
    const post = await expectStatus(server, 201, 'POST', '/api/posts', { as: w.B.admin, form });
    const postFile = path.join(server.uploadDir, path.basename(JSON.parse(post.body.media)[0]));
    const relative = await expectStatus(server, 201, 'POST', '/api/family/relatives', {
      as: w.B.member, body: { name: `Cụ cố ${B_MARK}`, relation_type: 'cha' },
    });
    const relativeAvatar = await expectStatus(server, 200, 'POST', `/api/users/${relative.body.user_id}/avatar`, {
      as: w.B.member, form: imageForm('avatar'),
    });
    const relativeFile = path.join(server.uploadDir, path.basename(relativeAvatar.body.url));
    const avatar = await expectStatus(server, 200, 'POST', `/api/users/${w.B.member.id}/avatar`, { as: w.B.member, form: imageForm('avatar') });
    const avatarFile = path.join(server.uploadDir, path.basename(avatar.body.url));
    // Ảnh đại diện có từ trước khi tách gia đình được migration ghi nhận cho CẢ gia đình đầu tiên
    // lẫn chủ ảnh: dựng lại đúng tình huống đó cho ảnh của một người còn tài khoản.
    writeDb(server, db => db.prepare('UPDATE uploads SET family_id = ? WHERE filename = ?').run(w.B.family.id, path.basename(avatarFile)));
    // A cũng có một hồ sơ không có đăng nhập: phải còn nguyên
    const relativeA = await expectStatus(server, 201, 'POST', '/api/family/relatives', {
      as: w.A.member, body: { name: `Cụ cố ${A_MARK}`, relation_type: 'cha' },
    });
    for (const file of [postFile, relativeFile, avatarFile]) assert.ok(fs.existsSync(file), `thiếu file ${file}`);

    const target = `/api/server-admin/families/${w.B.family.id}`;
    const usersBefore = one<{ n: number }>('SELECT COUNT(*) AS n FROM users').n;
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectStatus(server, 400, 'DELETE', target, { as: root, body: { admin_password: root.password } });
      await expectStatus(server, 400, 'DELETE', target, { as: root, body: { confirm_name: 'Sai tên', admin_password: root.password } });
      await expectStatus(server, 400, 'DELETE', target, { as: root, body: { confirm_name: w.B.family.name } });
      await expectStatus(server, 400, 'DELETE', target, { as: root, body: { confirm_name: w.B.family.name, admin_password: 'sai-mat-khau' } });
      await expectStatus(server, 404, 'DELETE', '/api/server-admin/families/khong-co', {
        as: root, body: { confirm_name: w.B.family.name, admin_password: root.password },
      });
    });

    // Người ở cả hai nhà đang nhớ B là gia đình mở gần nhất; xoá B sẽ xoá dấu nhớ đó (kiểm ở dưới
    // bằng một người khác). Cho họ mở A trước để phép so "A không đổi gì" dưới đây vẫn chặt.
    await switchFamily(server, w.bothInB, w.A.family.id);
    assert.equal(one<{ last_family_id: string }>('SELECT last_family_id FROM users WHERE id = ?', w.B.member.id).last_family_id, w.B.family.id);
    const inB = await connectSocket(server, w.B.member);
    const inA = await connectSocket(server, w.A.member);
    const kicked = new Promise<void>(resolve => inB.socket.once('disconnect', () => resolve()));
    await expectFamilyUntouched(server, w.A.family.id, async () => {
      const done = await expectStatus(server, 200, 'DELETE', target, {
        as: root, body: { confirm_name: w.B.family.name, admin_password: root.password },
      });
      assert.equal(done.body.removed_profiles, 1);
      assert.equal(done.body.files_not_removed, 0);
    });
    // người đang mở gia đình vừa bị xoá bị ngắt kết nối; người của gia đình khác không bị gì, không nghe gì
    try {
      await Promise.race([
        kicked,
        settle(3000).then(() => { throw new Error('socket của gia đình bị xoá không bị ngắt'); }),
      ]);
      assert.equal(inA.socket.connected, true);
      const heard = JSON.stringify(inA.events);
      for (const mark of [B_MARK, w.B.family.id, ...peopleOf(w.B)]) {
        assert.equal(heard.includes(mark), false, `socket của A nghe được "${mark}" khi B bị xoá`);
      }
    } finally {
      inA.close();
      inB.close();
    }

    assert.equal(one<{ last_family_id: string | null }>('SELECT last_family_id FROM users WHERE id = ?', w.B.member.id).last_family_id, null);
    // không còn dòng nào của B
    for (const table of [
      'family_members', 'family_nodes', 'relationships', 'relationship_requests', 'posts', 'albums', 'events',
      'conversations', 'branches', 'invite_tokens', 'tree_shares', 'notifications', 'uploads',
    ]) assert.equal(count(table, w.B.family.id), 0, `bảng ${table} còn dòng của gia đình đã xoá`);
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM families WHERE id = ?', w.B.family.id).n, 0);
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM comments WHERE post_id = ?', post.body.id).n, 0);
    assert.equal(fs.existsSync(postFile), false, 'ảnh bài viết của gia đình đã xoá còn trên đĩa');
    assert.equal(fs.existsSync(relativeFile), false, 'ảnh của hồ sơ đã xoá còn trên đĩa');

    // tài khoản có đăng nhập còn nguyên (kể cả ảnh đại diện), chỉ hồ sơ không có đăng nhập của B bị xoá
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM users').n, usersBefore - 1);
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE id = ?', relative.body.user_id).n, 0);
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE id = ?', relativeA.body.user_id).n, 1);
    assert.ok(fs.existsSync(avatarFile), 'ảnh đại diện của người còn tài khoản đã bị xoá');
    assert.deepEqual(
      { ...one<object>('SELECT family_id, owner_user_id FROM uploads WHERE filename = ?', path.basename(avatarFile)) },
      { family_id: null, owner_user_id: w.B.member.id },
    );

    // người chỉ ở B: đăng nhập được, không còn gia đình nào; token cũ không mở được gì
    const login = await expectStatus(server, 200, 'POST', '/api/auth/login', {
      body: { email: w.B.member.email, password: w.B.member.password }, headers: { 'X-Forwarded-For': w.B.member.ip },
    });
    assert.equal(login.body.user.family_id, null);
    assert.deepEqual(login.body.user.families, []);
    for (const actor of [w.B.admin, w.B.member, w.bothInB]) {
      const res = await expectStatus(server, 403, 'GET', '/api/posts', { as: actor });
      assert.equal(res.body.code, 'family_required');
    }
    // người ở cả hai nhà vẫn dùng A bình thường
    const feed = await expectStatus(server, 200, 'GET', '/api/posts', { as: w.bothInA });
    assertNoLeak(feed, [B_MARK], 'bảng tin A sau khi xoá B');
    const list = await expectStatus(server, 200, 'GET', '/api/server-admin/families', { as: root });
    assert.equal(list.body.some((f: { id: string }) => f.id === w.B.family.id), false);
    // xoá lần hai: không còn gì để xoá
    await expectStatus(server, 404, 'DELETE', target, { as: root, body: { confirm_name: w.B.family.name, admin_password: root.password } });
  });
});

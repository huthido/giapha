import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, call, register, login, createFamily, switchFamily, joinByInvite, forgeToken, writeDb,
  TestServer, Registered, TestFamily,
} from './helpers/harness';

// Phiên đăng nhập theo gia đình: gia đình đang mở nằm trong token, mỗi yêu cầu kiểm lại tư cách
// thành viên, và lời mời là đường đưa người vào gia đình.

let server: TestServer;
before(async () => { server = await startServer(); });
after(async () => { await server?.stop(); });

const count = (sql: string, ...params: unknown[]): number => {
  const db = server.openDb();
  try { return (db.prepare(sql).get(...params) as { n: number }).n; } finally { db.close(); }
};

describe('tài khoản mới', () => {
  let dau: Registered;
  let hai: Registered;

  test('chưa thuộc gia đình nào, không tự có node trên cây, không tự thành admin', async () => {
    dau = await register(server, 'Người Đầu Tiên');
    hai = await register(server, 'Người Thứ Hai');
    for (const who of [dau, hai]) {
      const me = await call(server, 'GET', '/api/auth/me', { as: who });
      assert.equal(me.status, 200, me.text);
      assert.equal(me.body.family_id, null);
      assert.equal(me.body.family_name, null);
      assert.deepEqual(me.body.families, []);
      assert.equal(me.body.role, 'member');
      assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?', who.id), 0);
      assert.equal(count('SELECT COUNT(*) AS n FROM family_nodes WHERE user_id = ?', who.id), 0);
    }
  });

  test('chỉ tài khoản đầu tiên của máy chủ trống là quản trị máy chủ', async () => {
    const [a, b] = await Promise.all([
      call(server, 'GET', '/api/auth/me', { as: dau }),
      call(server, 'GET', '/api/auth/me', { as: hai }),
    ]);
    assert.equal(a.body.is_server_admin, 1);
    assert.equal(b.body.is_server_admin, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM users WHERE is_server_admin = 1'), 1);
  });

  test('phản hồi đăng nhập / đăng ký không lộ cột nội bộ', async () => {
    const res = await call(server, 'POST', '/api/auth/login', {
      body: { email: dau.email, password: dau.password }, headers: { 'X-Forwarded-For': dau.ip },
    });
    assert.equal(res.status, 200, res.text);
    for (const column of ['password', 'token_version', 'password_set_by_other', 'last_family_id']) {
      assert.equal(column in res.body.user, false, `lộ cột ${column}`);
    }
  });

  test('route của gia đình từ chối người chưa có gia đình bằng 403 family_required', async () => {
    const res = await call(server, 'GET', '/api/invites', { as: hai });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'family_required');
    const create = await call(server, 'POST', '/api/invites', { as: hai, body: {} });
    assert.equal(create.status, 403);
    assert.equal(count('SELECT COUNT(*) AS n FROM invite_tokens'), 0);
  });
});

describe('gia đình đang mở nằm trong token', () => {
  let an: Registered;      // admin gia đình A
  let binh: Registered;    // admin gia đình B
  let chung: Registered;   // thành viên của cả A và B
  let famA: TestFamily;
  let famB: TestFamily;
  let chungA: Registered;
  let chungB: Registered;

  before(async () => {
    an = await register(server, 'An Nhà A');
    binh = await register(server, 'Bình Nhà B');
    chung = await register(server, 'Chung Hai Nhà');
    ({ family: famA, founder: an } = await createFamily(server, an, 'Nha A'));
    ({ family: famB, founder: binh } = await createFamily(server, binh, 'Nha B'));
    chungA = await joinByInvite(server, an, chung);
    chungB = await joinByInvite(server, binh, chung);
  });

  test('người sáng lập là admin của gia đình mình và chỉ của gia đình mình', async () => {
    const me = await call(server, 'GET', '/api/auth/me', { as: an });
    assert.equal(me.body.family_id, famA.id);
    assert.equal(me.body.family_name, 'Nha A');
    assert.equal(me.body.role, 'admin');
    assert.deepEqual(me.body.families, [{ id: famA.id, name: 'Nha A', role: 'admin' }]);
  });

  test('người ở hai gia đình: mỗi token mở đúng một gia đình', async () => {
    const [inA, inB] = await Promise.all([
      call(server, 'GET', '/api/auth/me', { as: chungA }),
      call(server, 'GET', '/api/auth/me', { as: chungB }),
    ]);
    assert.equal(inA.body.family_id, famA.id);
    assert.equal(inB.body.family_id, famB.id);
    assert.equal(inA.body.role, 'member');
    assert.deepEqual(inA.body.families.map((f: TestFamily) => f.id).sort(), [famA.id, famB.id].sort());
  });

  test('đăng nhập lại mở gia đình dùng gần nhất', async () => {
    await switchFamily(server, chung, famA.id);
    assert.equal((await call(server, 'GET', '/api/auth/me', { as: await login(server, chung) })).body.family_id, famA.id);
    await switchFamily(server, chung, famB.id);
    assert.equal((await call(server, 'GET', '/api/auth/me', { as: await login(server, chung) })).body.family_id, famB.id);
  });

  test('không chuyển được sang gia đình mình không ở, và không phân biệt được với gia đình không tồn tại', async () => {
    const other = await call(server, 'POST', '/api/auth/switch-family', { as: an, body: { family_id: famB.id } });
    const missing = await call(server, 'POST', '/api/auth/switch-family', { as: an, body: { family_id: 'khong-co' } });
    assert.equal(other.status, 404);
    assert.equal(missing.status, 404);
    assert.deepEqual(other.body, missing.body);
    assert.equal(other.text.includes('Nha B'), false);
    for (const body of [{}, { family_id: null }, { family_id: 5 }, { family_id: [famB.id] }]) {
      assert.equal((await call(server, 'POST', '/api/auth/switch-family', { as: an, body })).status, 404);
    }
  });

  test('token tự nêu một gia đình mình không ở thì không mở được gia đình nào', async () => {
    const tv = 0;
    const forged = { ...an, token: forgeToken({ userId: an.id, tv, fid: famB.id }) };
    const me = await call(server, 'GET', '/api/auth/me', { as: forged });
    assert.equal(me.status, 200);
    assert.equal(me.body.family_id, null, 'không được rơi sang gia đình B, cũng không tự về gia đình A');
    const scoped = await call(server, 'GET', '/api/invites', { as: forged });
    assert.equal(scoped.status, 403);
    assert.equal(scoped.body.code, 'family_required');
  });

  test('token cấp trước khi có nhiều gia đình (không có fid) mở gia đình mặc định', async () => {
    const legacy = { ...an, token: forgeToken({ userId: an.id, tv: 0 }) };
    const me = await call(server, 'GET', '/api/auth/me', { as: legacy });
    assert.equal(me.body.family_id, famA.id);
    assert.equal((await call(server, 'GET', '/api/invites', { as: legacy })).status, 200);
  });

  test('bị gỡ khỏi gia đình: token của gia đình đó bị từ chối ngay, gia đình còn lại vẫn dùng được', async () => {
    const dung = await register(server, 'Dũng Sắp Bị Gỡ');
    const dungA = await joinByInvite(server, an, dung);
    const dungB = await joinByInvite(server, binh, dung);
    assert.equal((await call(server, 'GET', '/api/invites', { as: dungA })).status, 200);

    writeDb(server, db => db.prepare('DELETE FROM family_members WHERE family_id = ? AND user_id = ?').run(famA.id, dung.id));

    const denied = await call(server, 'GET', '/api/invites', { as: dungA });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'family_required');
    const me = await call(server, 'GET', '/api/auth/me', { as: dungA });
    assert.equal(me.body.family_id, null);
    assert.deepEqual(me.body.families.map((f: TestFamily) => f.id), [famB.id]);
    assert.equal((await call(server, 'GET', '/api/invites', { as: dungB })).status, 200);
    assert.equal((await call(server, 'POST', '/api/auth/switch-family', { as: dungA, body: { family_id: famA.id } })).status, 404);
  });

  test('vai trò đọc lại ở mỗi yêu cầu: hạ quyền có hiệu lực ngay với token đang dùng', async () => {
    const em = await register(server, 'Em Được Nâng Quyền');
    const emA = await joinByInvite(server, an, em);
    writeDb(server, db => db.prepare(`UPDATE family_members SET role = 'admin' WHERE family_id = ? AND user_id = ?`).run(famA.id, em.id));
    assert.equal((await call(server, 'GET', '/api/auth/me', { as: emA })).body.role, 'admin');
    writeDb(server, db => db.prepare(`UPDATE family_members SET role = 'member' WHERE family_id = ? AND user_id = ?`).run(famA.id, em.id));
    assert.equal((await call(server, 'GET', '/api/auth/me', { as: emA })).body.role, 'member');
  });

  /** Nội dung (chưa kiểm chữ ký) của một JWT. */
  const claims = (token: string): { exp: number; fid?: string; ra?: number } =>
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

  test('token cấp lại khi chuyển gia đình / nhận lời mời không dài hạn hơn token đang dùng', async () => {
    // Token sắp hết hạn (còn 60 giây): ai cầm nó cũng không được đổi lấy một phiên 30 ngày
    const exp = Math.floor(Date.now() / 1000) + 60;
    const shortLived = { ...chung, token: forgeToken({ userId: chung.id, tv: 0, fid: famA.id, exp }) };
    const switched = await call(server, 'POST', '/api/auth/switch-family', { as: shortLived, body: { family_id: famB.id } });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(claims(switched.body.token).exp, exp);
    assert.equal(claims(switched.body.token).fid, famB.id);
    const again = await call(server, 'POST', '/api/auth/switch-family', {
      as: { ...chung, token: switched.body.token }, body: { family_id: famA.id },
    });
    assert.equal(claims(again.body.token).exp, exp, 'chuyển qua lại nhiều lần cũng không gia hạn');

    const guest = await register(server, 'Khách Token Ngắn');
    const guestShort = { ...guest, token: forgeToken({ userId: guest.id, tv: 0, exp }) };
    const invite = await call(server, 'POST', '/api/invites', { as: an, body: {} });
    const accepted = await call(server, 'POST', `/api/invites/accept/${invite.body.token}`, { as: guestShort });
    assert.equal(accepted.status, 200, accepted.text);
    assert.equal(claims(accepted.body.token).exp, exp);
  });

  test('đổi mật khẩu: phiên giữ nguyên gia đình đang mở dù máy khác vừa chuyển sang gia đình kia', async () => {
    const hai = await register(server, 'Hai Máy Hai Nhà');
    const may1 = await joinByInvite(server, an, hai);          // máy 1 đang mở A
    await joinByInvite(server, binh, may1);                     // máy 2 vào B → gia đình dùng gần nhất là B
    const changed = await call(server, 'POST', '/api/auth/change-password', {
      as: may1, body: { current_password: hai.password, new_password: 'mat-khau-moi-456' },
    });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(claims(changed.body.token).fid, famA.id);
    const me = await call(server, 'GET', '/api/auth/me', { as: { ...hai, token: changed.body.token } });
    assert.equal(me.body.family_id, famA.id, 'phiên của máy 1 đã nhảy sang gia đình khác');
  });

  test('đổi mật khẩu sau khi bị gỡ khỏi gia đình đang mở: token mới không tự mở gia đình khác', async () => {
    const ba = await register(server, 'Ba Vừa Bị Gỡ');
    const baA = await joinByInvite(server, an, ba);
    await joinByInvite(server, binh, baA);
    writeDb(server, db => db.prepare('DELETE FROM family_members WHERE family_id = ? AND user_id = ?').run(famA.id, ba.id));
    const changed = await call(server, 'POST', '/api/auth/change-password', {
      as: baA, body: { current_password: ba.password, new_password: 'mat-khau-moi-789' },
    });
    assert.equal(changed.status, 200, changed.text);
    const next = { ...ba, token: changed.body.token };
    const scoped = await call(server, 'GET', '/api/invites', { as: next });
    assert.equal(scoped.status, 403);
    assert.equal(scoped.body.code, 'family_required');
    // họ phải tự chọn gia đình còn lại, không bị đưa sang đó trong im lặng
    assert.equal((await call(server, 'POST', '/api/auth/switch-family', { as: next, body: { family_id: famB.id } })).status, 200);
  });
});

describe('lời mời đưa người vào gia đình', () => {
  let an: Registered;
  let binh: Registered;
  let famA: TestFamily;
  let famB: TestFamily;

  before(async () => {
    an = await register(server, 'An Mời');
    binh = await register(server, 'Bình Mời');
    ({ family: famA, founder: an } = await createFamily(server, an, 'Nha Moi A'));
    ({ family: famB, founder: binh } = await createFamily(server, binh, 'Nha Moi B'));
  });

  const invite = async (by: Registered, body: Record<string, unknown> = {}) => {
    const res = await call(server, 'POST', '/api/invites', { as: by, body });
    assert.equal(res.status, 201, res.text);
    return res.body as { id: string; token: string };
  };

  test('xem trước (không cần đăng nhập) nêu tên gia đình và người mời, không gì khác', async () => {
    const inv = await invite(an, { relation_type: 'con', invitee_name: 'Cháu Mới' });
    const preview = await call(server, 'GET', `/api/invites/preview/${inv.token}`);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.family_name, 'Nha Moi A');
    assert.equal(preview.body.inviter_name, 'An Mời');
    assert.equal(preview.body.relation_type, 'con');
    for (const hidden of ['family_id', 'created_by', 'email', 'used_by']) {
      assert.equal(hidden in preview.body, false, `xem trước lộ ${hidden}`);
    }
  });

  test('nhận lời mời: vào đúng gia đình của lời mời, có node, có quan hệ hai chiều, nhận token mở gia đình đó', async () => {
    const moi = await register(server, 'Người Mới Vào');
    const inv = await invite(an, { relation_type: 'con' });
    const res = await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: moi });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.family_id, famA.id);
    assert.equal(res.body.role, 'member');

    const me = await call(server, 'GET', '/api/auth/me', { as: { ...moi, token: res.body.token } });
    assert.equal(me.body.family_id, famA.id);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ? AND user_id = ?', famA.id, moi.id), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_nodes WHERE family_id = ? AND user_id = ?', famA.id, moi.id), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM relationships WHERE family_id = ? AND (user_id = ? OR related_user_id = ?)', famA.id, moi.id, moi.id), 2);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ? AND user_id = ?', famB.id, moi.id), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM relationships WHERE family_id = ?', famB.id), 0);
  });

  test('một lời mời chỉ dùng được một lần, kể cả khi hai người bấm cùng lúc', async () => {
    const [x, y] = [await register(server, 'Người X'), await register(server, 'Người Y')];
    const inv = await invite(an);
    const results = await Promise.all([
      call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: x }),
      call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: y }),
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 410]);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ? AND user_id IN (?, ?)', famA.id, x.id, y.id), 1);
    assert.equal((await call(server, 'GET', `/api/invites/preview/${inv.token}`)).status, 410);
  });

  test('người đã nhận gọi lại (phản hồi lần trước bị mất) được trả token của gia đình đó; người khác và người đã bị gỡ thì không', async () => {
    const khach = await register(server, 'Khách Mạng Chập Chờn');
    const inv = await invite(an);
    const first = await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: khach });
    assert.equal(first.status, 200, first.text);
    const snapshot = () => JSON.stringify([
      count('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', famA.id),
      count('SELECT COUNT(*) AS n FROM family_nodes WHERE family_id = ?', famA.id),
      count('SELECT COUNT(*) AS n FROM relationships WHERE family_id = ?', famA.id),
    ]);
    const before = snapshot();

    const again = await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: khach });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.family_id, famA.id);
    assert.equal(snapshot(), before, 'gọi lại không được ghi thêm gì');
    const me = await call(server, 'GET', '/api/auth/me', { as: { ...khach, token: again.body.token } });
    assert.equal(me.body.family_id, famA.id);

    // người khác cầm cùng link: vẫn bị từ chối
    const la = await register(server, 'Người Nhặt Được Link');
    assert.equal((await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: la })).status, 410);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?', la.id), 0);

    // đã bị gỡ khỏi gia đình: link cũ không đưa trở lại
    assert.equal((await call(server, 'DELETE', `/api/users/${khach.id}/membership`, { as: an })).status, 200);
    assert.equal((await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: khach })).status, 410);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ? AND user_id = ?', famA.id, khach.id), 0);
  });

  test('không tự nhận lời mời của mình; lời mời đã thu hồi không dùng được', async () => {
    const inv = await invite(an);
    assert.equal((await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: an })).status, 400);
    assert.equal((await call(server, 'DELETE', `/api/invites/${inv.id}`, { as: an })).status, 200);
    const khach = await register(server, 'Khách Đến Muộn');
    assert.equal((await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: khach })).status, 410);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?', khach.id), 0);
  });

  test('lời mời của người đã rời gia đình mất hiệu lực', async () => {
    const tam = await joinByInvite(server, an, await register(server, 'Thành Viên Tạm'));
    const inv = await invite(tam);
    writeDb(server, db => db.prepare('DELETE FROM family_members WHERE family_id = ? AND user_id = ?').run(famA.id, tam.id));
    assert.equal((await call(server, 'GET', `/api/invites/preview/${inv.token}`)).status, 410);
    const khach = await register(server, 'Khách Cầm Link Cũ');
    assert.equal((await call(server, 'POST', `/api/invites/accept/${inv.token}`, { as: khach })).status, 410);
    assert.equal(count('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?', khach.id), 0);
  });

  test('gia đình khác không thấy, không thu hồi được lời mời của gia đình này', async () => {
    const inv = await invite(an, { invitee_name: 'DAU-RIENG-NHA-A' });
    const list = await call(server, 'GET', '/api/invites', { as: binh });
    assert.equal(list.status, 200);
    assert.equal(list.text.includes('DAU-RIENG-NHA-A'), false);
    assert.equal(list.text.includes(inv.id), false);
    assert.equal((await call(server, 'DELETE', `/api/invites/${inv.id}`, { as: binh })).status, 404);
    assert.equal(count(`SELECT COUNT(*) AS n FROM invite_tokens WHERE id = ? AND status = 'pending'`, inv.id), 1);

    // Thành viên khác của CÙNG gia đình cũng không thu hồi hộ được
    const cung = await joinByInvite(server, an, await register(server, 'Cùng Nhà A'));
    assert.equal((await call(server, 'DELETE', `/api/invites/${inv.id}`, { as: cung })).status, 404);
  });

  test('người ở hai gia đình chỉ thấy lời mời mình tạo trong gia đình đang mở', async () => {
    const hai = await register(server, 'Hai Nhà Mời');
    const haiA = await joinByInvite(server, an, hai);
    const haiB = await joinByInvite(server, binh, hai);
    const invA = await invite(haiA, { invitee_name: 'MOI-TU-NHA-A' });
    const listB = await call(server, 'GET', '/api/invites', { as: haiB });
    assert.equal(listB.text.includes('MOI-TU-NHA-A'), false);
    assert.equal((await call(server, 'DELETE', `/api/invites/${invA.id}`, { as: haiB })).status, 404);
    const listA = await call(server, 'GET', '/api/invites', { as: haiA });
    assert.equal(listA.text.includes('MOI-TU-NHA-A'), true);
  });
});

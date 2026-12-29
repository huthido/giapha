import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, register, login, createFamily, joinByInvite, call, TestServer, Registered,
} from './helpers/harness';
import { expectStatus } from './helpers/world';

// Mật khẩu do NGƯỜI KHÁC đặt (quản trị viên đặt lại, người tạo hồ sơ đặt hộ) không được theo tài
// khoản sang một gia đình khác: người đặt biết mật khẩu đó, nên nếu nó còn dùng được sau khi chủ
// tài khoản vào / tạo gia đình mới thì người đặt cũng vào được gia đình mới. Mọi đường vào một gia
// đình đòi tài khoản như vậy đặt mật khẩu mới ngay trong thao tác đó (lib/passwords.ts).

let server: TestServer;
let adminA: Registered;
let adminB: Registered;
let familyB: string;

const REQUIRED = 'own_password_required';

const flags = (userId: string): { password_set_by_other: number; password_known_by_other: number } => {
  const db = server.openDb();
  try {
    return db.prepare('SELECT password_set_by_other, password_known_by_other FROM users WHERE id = ?')
      .get(userId) as { password_set_by_other: number; password_known_by_other: number };
  } finally { db.close(); }
};
const isMember = (familyId: string, userId: string): boolean => {
  const db = server.openDb();
  try {
    return !!db.prepare('SELECT 1 FROM family_members WHERE family_id = ? AND user_id = ?').get(familyId, userId);
  } finally { db.close(); }
};
const inviteStatus = (token: string): string => {
  const db = server.openDb();
  try {
    return (db.prepare('SELECT status FROM invite_tokens WHERE token = ?').get(token) as { status: string }).status;
  } finally { db.close(); }
};

/** Một lời mời mới vào gia đình đang mở của `inviter`. */
async function inviteFrom(inviter: Registered): Promise<string> {
  const created = await expectStatus(server, 201, 'POST', '/api/invites', { as: inviter, body: {} });
  return created.body.token as string;
}

/**
 * Một thành viên của gia đình A vừa bị quản trị viên A đặt lại mật khẩu. Trả về: `victim` = chủ
 * tài khoản đăng nhập bằng mật khẩu được báo lại, `intruder` = quản trị viên A đăng nhập vào chính
 * tài khoản đó bằng mật khẩu mình vừa đặt (một phiên khác, một IP khác).
 */
async function resetMember(name: string, setPassword: string): Promise<{ victim: Registered; intruder: Registered }> {
  const member = await joinByInvite(server, adminA, await register(server, name));
  await expectStatus(server, 200, 'POST', '/api/auth/reset-password', {
    as: adminA, body: { user_id: member.id, new_password: setPassword, admin_password: adminA.password },
  });
  const known = { ...member, password: setPassword };
  return { victim: await login(server, known), intruder: await login(server, { ...known, ip: adminA.ip }) };
}

before(async () => {
  server = await startServer();
  await register(server, 'Quản Trị Máy Chủ'); // tài khoản đầu tiên, không dùng trong các phép thử
  ({ founder: adminA } = await createFamily(server, await register(server, 'Trưởng Nhà A'), 'Nhà A'));
  const b = await createFamily(server, await register(server, 'Trưởng Nhà B'), 'Nhà B');
  adminB = b.founder;
  familyB = b.family.id;
});
after(async () => { await server?.stop(); });

describe('nhận lời mời vào gia đình khác', () => {
  test('mật khẩu quản trị viên A đặt hộ không mở được gia đình B', async () => {
    const { victim, intruder } = await resetMember('Người Bị Đặt Lại', 'mat-khau-A-dat-1');
    assert.deepEqual(flags(victim.id), { password_set_by_other: 1, password_known_by_other: 1 });
    const invite = await inviteFrom(adminB);

    // Chưa đặt mật khẩu của riêng mình: từ chối, lời mời còn nguyên, chưa vào gia đình B
    const refused = await expectStatus(server, 409, 'POST', `/api/invites/accept/${invite}`, { as: victim });
    assert.equal(refused.body.code, REQUIRED);
    assert.equal(inviteStatus(invite), 'pending');
    assert.equal(isMember(familyB, victim.id), false);

    // Mật khẩu gửi lên không dùng được: vẫn chưa ghi gì
    const accept = (body: Record<string, unknown>) =>
      expectStatus(server, 400, 'POST', `/api/invites/accept/${invite}`, { as: victim, body });
    await accept({ current_password: 'mat-khau-A-dat-1', new_password: 'ngan' });
    // Chỉ cầm phiên đăng nhập mà không biết mật khẩu hiện tại thì không đặt được mật khẩu mới
    assert.match((await accept({ new_password: 'mat-khau-cua-rieng-toi' })).body.error, /mật khẩu hiện tại/);
    assert.match((await accept({ current_password: 'doan-sai', new_password: 'mat-khau-cua-rieng-toi' })).body.error, /không đúng/);
    assert.match(
      (await accept({ current_password: 'mat-khau-A-dat-1', new_password: 'mat-khau-A-dat-1' })).body.error,
      /khác mật khẩu hiện tại/,
    );
    assert.equal(inviteStatus(invite), 'pending');
    assert.equal(isMember(familyB, victim.id), false);
    await expectStatus(server, 200, 'GET', '/api/auth/me', { as: intruder });

    const accepted = await expectStatus(server, 200, 'POST', `/api/invites/accept/${invite}`, {
      as: victim, body: { current_password: 'mat-khau-A-dat-1', new_password: 'mat-khau-cua-rieng-toi' },
    });
    assert.equal(accepted.body.password_changed, true);
    assert.equal(accepted.body.family_id, familyB);
    assert.equal(isMember(familyB, victim.id), true);
    // Lời nhắc đổi mật khẩu tắt; dấu "người khác từng biết" thì ở lại (xem phép thử lách cờ bên dưới)
    assert.deepEqual(flags(victim.id), { password_set_by_other: 0, password_known_by_other: 1 });

    // Token trả về mở gia đình B
    const inB = { ...victim, token: accepted.body.token as string };
    const me = await expectStatus(server, 200, 'GET', '/api/auth/me', { as: inB });
    assert.equal(me.body.family_id, familyB);
    assert.equal(me.body.must_change_password, 0);

    // Quản trị viên A: phiên đã mở bằng mật khẩu cũ chết, mật khẩu cũ không đăng nhập được nữa
    await expectStatus(server, 401, 'GET', '/api/auth/me', { as: intruder });
    await expectStatus(server, 401, 'GET', '/api/family/tree', { as: intruder });
    await expectStatus(server, 401, 'POST', '/api/auth/switch-family', { as: intruder, body: { family_id: familyB } });
    await expectStatus(server, 401, 'POST', '/api/auth/login', {
      body: { email: victim.email, password: 'mat-khau-A-dat-1' }, headers: { 'X-Forwarded-For': adminA.ip },
    });
    // Chủ tài khoản: token cũ cũng hết hiệu lực, đăng nhập bằng mật khẩu mới được
    await expectStatus(server, 401, 'GET', '/api/auth/me', { as: victim });
    const relogged = await login(server, { ...victim, password: 'mat-khau-cua-rieng-toi' });
    await expectStatus(server, 200, 'GET', '/api/auth/me', { as: relogged });

    // Gọi lại đúng link đã nhận (phản hồi lần trước không về tới nơi): vào thẳng, không hỏi lại mật khẩu
    const again = await expectStatus(server, 200, 'POST', `/api/invites/accept/${invite}`, { as: relogged });
    assert.equal(again.body.family_id, familyB);
    assert.equal(again.body.password_changed, undefined);
  });

  test('tự "đổi mật khẩu" trước không thay được bước này (người đặt hộ cũng tự đổi được)', async () => {
    const { victim, intruder } = await resetMember('Người Bị Đổi Hộ', 'mat-khau-A-dat-2');
    // Quản trị viên A đăng nhập vào tài khoản đó rồi "đổi mật khẩu" để xoá lời nhắc
    const changed = await expectStatus(server, 200, 'POST', '/api/auth/change-password', {
      as: intruder, body: { current_password: 'mat-khau-A-dat-2', new_password: 'mat-khau-A-dat-3' },
    });
    assert.ok(changed.body.token);
    assert.deepEqual(flags(victim.id), { password_set_by_other: 0, password_known_by_other: 1 });

    // Chủ tài khoản được báo mật khẩu "mới", đăng nhập rồi nhận lời mời của B: vẫn phải đặt mật khẩu riêng
    const owner = await login(server, { ...victim, password: 'mat-khau-A-dat-3' });
    const invite = await inviteFrom(adminB);
    const refused = await expectStatus(server, 409, 'POST', `/api/invites/accept/${invite}`, { as: owner });
    assert.equal(refused.body.code, REQUIRED);
    await expectStatus(server, 200, 'POST', `/api/invites/accept/${invite}`, {
      as: owner, body: { current_password: 'mat-khau-A-dat-3', new_password: 'chi-minh-toi-biet-2' },
    });
    await expectStatus(server, 401, 'GET', '/api/auth/me', { as: { ...intruder, token: changed.body.token as string } });
    await expectStatus(server, 401, 'POST', '/api/auth/login', {
      body: { email: victim.email, password: 'mat-khau-A-dat-3' }, headers: { 'X-Forwarded-For': adminA.ip },
    });
  });

  test('người đặt hộ tự tạo một gia đình trống dưới tên tài khoản cũng không xoá được dấu: lần vào gia đình sau vẫn thay mật khẩu', async () => {
    const { victim, intruder } = await resetMember('Người Bị Lách Cờ', 'mat-khau-A-dat-7');
    // Quản trị viên A, đang đăng nhập vào tài khoản đó, tạo một gia đình trống và "đặt mật khẩu riêng"
    const laundered = await expectStatus(server, 201, 'POST', '/api/families', {
      as: intruder, body: { name: 'Nhà Trống Để Lách', current_password: 'mat-khau-A-dat-7', new_password: 'mat-khau-A-dat-8' },
    });
    assert.equal(laundered.body.password_changed, true);
    assert.equal(flags(victim.id).password_known_by_other, 1);
    const stillIn = { ...intruder, token: laundered.body.token as string };

    // Chủ tài khoản được báo mật khẩu "mới", đăng nhập rồi vào gia đình B: vẫn bị đòi đặt mật khẩu
    const owner = await login(server, { ...victim, password: 'mat-khau-A-dat-8' });
    const invite = await inviteFrom(adminB);
    const refused = await expectStatus(server, 409, 'POST', `/api/invites/accept/${invite}`, { as: owner });
    assert.equal(refused.body.code, REQUIRED);
    const accepted = await expectStatus(server, 200, 'POST', `/api/invites/accept/${invite}`, {
      as: owner, body: { current_password: 'mat-khau-A-dat-8', new_password: 'chi-minh-toi-biet-8' },
    });
    // Quản trị viên A mất cả phiên lẫn mật khẩu ngay lúc chủ tài khoản vào gia đình B
    await expectStatus(server, 401, 'GET', '/api/auth/me', { as: stillIn });
    await expectStatus(server, 401, 'POST', '/api/auth/switch-family', { as: stillIn, body: { family_id: familyB } });
    await expectStatus(server, 401, 'POST', '/api/auth/login', {
      body: { email: victim.email, password: 'mat-khau-A-dat-8' }, headers: { 'X-Forwarded-For': adminA.ip },
    });

    // Lần vào gia đình kế tiếp vẫn hỏi
    const inB = { ...victim, token: accepted.body.token as string };
    const { founder: adminC } = await createFamily(server, await register(server, 'Trưởng Nhà C'), 'Nhà C');
    const next = await expectStatus(server, 409, 'POST', `/api/invites/accept/${await inviteFrom(adminC)}`, { as: inB });
    assert.equal(next.body.code, REQUIRED);
  });

  test('phiên bị thu hồi trong lúc yêu cầu đang chờ băm mật khẩu không nhận được token còn sống', async () => {
    // Tài khoản vào nhà A bằng một link mời (giữ lại link đó), rồi bị quản trị viên A đặt lại mật khẩu
    const member = await register(server, 'Người Bị Giữ Phiên');
    const usedInvite = await inviteFrom(adminA);
    await expectStatus(server, 200, 'POST', `/api/invites/accept/${usedInvite}`, { as: member });
    await expectStatus(server, 200, 'POST', '/api/auth/reset-password', {
      as: adminA, body: { user_id: member.id, new_password: 'mat-khau-A-dat-9', admin_password: adminA.password },
    });
    const known = { ...member, password: 'mat-khau-A-dat-9' };
    const victim = await login(server, known);
    const intruder = await login(server, { ...known, ip: adminA.ip });

    // Kẻ giữ phiên gọi liên tục link đã dùng (đường "gọi lại" trả token không đổi gì), kèm mật
    // khẩu để yêu cầu nằm chờ ở bước băm; cùng lúc chủ tài khoản tạo gia đình và thay mật khẩu.
    const replay = () => call(server, 'POST', `/api/invites/accept/${usedInvite}`, {
      as: intruder, body: { current_password: 'mat-khau-A-dat-9', new_password: 'ke-giu-phien-dat-9' },
    });
    const early = [replay(), replay(), replay()];
    const rotate = call(server, 'POST', '/api/families', {
      as: victim, body: { name: 'Nhà Của Người Bị Giữ Phiên', current_password: 'mat-khau-A-dat-9', new_password: 'chi-minh-toi-biet-9' },
    });
    const late = [replay(), replay(), replay()];
    const [rotated, ...replays] = await Promise.all([rotate, ...early, ...late]);
    assert.equal(rotated.status, 201, rotated.text);

    // Yêu cầu nào tới trước lần thay mật khẩu thì nhận token (nay đã chết); tới sau thì bị 401.
    // Không token nào kẻ giữ phiên cầm được còn dùng được.
    for (const res of replays) {
      assert.ok(res.status === 200 || res.status === 401, `gọi lại trả ${res.status}: ${res.text}`);
      if (res.status === 200) {
        await expectStatus(server, 401, 'GET', '/api/auth/me', { as: { ...intruder, token: res.body.token as string } });
      }
    }
    await expectStatus(server, 401, 'GET', '/api/auth/me', { as: intruder });
    await expectStatus(server, 200, 'GET', '/api/auth/me', { as: { ...victim, token: rotated.body.token as string } });
  });

  test('lời mời hỏng thì báo lỗi của lời mời, không hỏi mật khẩu', async () => {
    const { victim } = await resetMember('Người Cầm Link Hỏng', 'mat-khau-A-dat-4');
    const missing = await expectStatus(server, 404, 'POST', '/api/invites/accept/khong-co-link-nay', { as: victim });
    assert.equal(missing.body.code, undefined);
    const invite = await inviteFrom(adminB);
    const revoked = await expectStatus(server, 200, 'GET', '/api/invites', { as: adminB });
    const row = (revoked.body as { id: string; token: string }[]).find(i => i.token === invite);
    await expectStatus(server, 200, 'DELETE', `/api/invites/${row?.id}`, { as: adminB });
    const gone = await expectStatus(server, 410, 'POST', `/api/invites/accept/${invite}`, { as: victim });
    assert.equal(gone.body.code, undefined);
  });

  test('tài khoản tự đặt mật khẩu từ đầu không bị hỏi; mật khẩu gửi thừa bị bỏ qua', async () => {
    const plain = await joinByInvite(server, adminA, await register(server, 'Người Tự Đăng Ký'));
    assert.deepEqual(flags(plain.id), { password_set_by_other: 0, password_known_by_other: 0 });
    const accepted = await expectStatus(server, 200, 'POST', `/api/invites/accept/${await inviteFrom(adminB)}`, {
      as: plain, body: { current_password: plain.password, new_password: 'khong-ai-hoi-ca-123' },
    });
    assert.equal(accepted.body.password_changed, undefined);
    // Token cũ còn sống, mật khẩu cũ còn dùng được, mật khẩu gửi thừa không được đặt
    await expectStatus(server, 200, 'GET', '/api/auth/me', { as: plain });
    await login(server, plain);
    await expectStatus(server, 401, 'POST', '/api/auth/login', { body: { email: plain.email, password: 'khong-ai-hoi-ca-123' } });
  });

  test('hồ sơ người thân được tạo kèm mật khẩu, hoặc được cấp đăng nhập sau, cũng phải đặt mật khẩu riêng', async () => {
    const stamp = Date.now();
    const created = await expectStatus(server, 201, 'POST', '/api/family/relatives', {
      as: adminA,
      body: { name: 'Em Được Tạo Sẵn', relation_type: 'em', email: `tao-san.${stamp}@example.test`, password: 'mat-khau-tao-san-1' },
    });
    assert.deepEqual(flags(created.body.user_id), { password_set_by_other: 1, password_known_by_other: 1 });

    const profile = await expectStatus(server, 201, 'POST', '/api/family/relatives', {
      as: adminA, body: { name: 'Em Chưa Có Đăng Nhập', relation_type: 'em' },
    });
    assert.deepEqual(flags(profile.body.user_id), { password_set_by_other: 0, password_known_by_other: 0 });
    const email = `cap-sau.${stamp}@example.test`;
    await expectStatus(server, 200, 'PUT', `/api/family/relatives/${profile.body.user_id}/credentials`, {
      as: adminA, body: { email, password: 'mat-khau-cap-sau-1' },
    });
    assert.deepEqual(flags(profile.body.user_id), { password_set_by_other: 1, password_known_by_other: 1 });

    const logged = await call(server, 'POST', '/api/auth/login', { body: { email, password: 'mat-khau-cap-sau-1' } });
    assert.equal(logged.status, 200, logged.text);
    const relative = { token: logged.body.token as string, ip: '10.200.0.1' };
    const refused = await expectStatus(server, 409, 'POST', `/api/invites/accept/${await inviteFrom(adminB)}`, { as: relative });
    assert.equal(refused.body.code, REQUIRED);
  });
});

describe('tạo gia đình mới', () => {
  test('mật khẩu quản trị viên A đặt hộ không mở được gia đình chủ tài khoản vừa tạo', async () => {
    const { victim, intruder } = await resetMember('Người Lập Nhà Riêng', 'mat-khau-A-dat-5');
    const families = (): number => {
      const db = server.openDb();
      try { return (db.prepare('SELECT COUNT(*) AS n FROM families').get() as { n: number }).n; } finally { db.close(); }
    };
    const before = families();

    const refused = await expectStatus(server, 409, 'POST', '/api/families', { as: victim, body: { name: 'Nhà Riêng' } });
    assert.equal(refused.body.code, REQUIRED);
    await expectStatus(server, 400, 'POST', '/api/families', {
      as: victim, body: { name: 'Nhà Riêng', current_password: 'mat-khau-A-dat-5', new_password: 'mat-khau-A-dat-5' },
    });
    await expectStatus(server, 400, 'POST', '/api/families', {
      as: victim, body: { name: 'Nhà Riêng', new_password: 'mat-khau-rieng-nha-moi' },
    });
    // Tên hỏng thì báo lỗi tên, mật khẩu chưa bị thay
    await expectStatus(server, 400, 'POST', '/api/families', {
      as: victim, body: { name: '   ', current_password: 'mat-khau-A-dat-5', new_password: 'mat-khau-rieng-nha-moi' },
    });
    assert.equal(families(), before);
    await expectStatus(server, 200, 'GET', '/api/auth/me', { as: intruder });

    const created = await expectStatus(server, 201, 'POST', '/api/families', {
      as: victim, body: { name: 'Nhà Riêng', current_password: 'mat-khau-A-dat-5', new_password: 'mat-khau-rieng-nha-moi' },
    });
    assert.equal(created.body.password_changed, true);
    assert.equal(created.body.role, 'admin');
    assert.equal(families(), before + 1);
    const founder = { ...victim, token: created.body.token as string };
    const me = await expectStatus(server, 200, 'GET', '/api/auth/me', { as: founder });
    assert.equal(me.body.family_id, created.body.family_id);

    await expectStatus(server, 401, 'GET', '/api/auth/me', { as: intruder });
    await expectStatus(server, 401, 'POST', '/api/auth/switch-family', {
      as: intruder, body: { family_id: created.body.family_id },
    });
    await expectStatus(server, 401, 'POST', '/api/auth/login', {
      body: { email: victim.email, password: 'mat-khau-A-dat-5' }, headers: { 'X-Forwarded-For': adminA.ip },
    });
  });
});

describe('hạn mức thử mật khẩu', () => {
  test('nhập sai mật khẩu hiện tại là một lần đoán mật khẩu: bị chặn sau 10 lần; không gửi mật khẩu thì không bị chặn theo', async () => {
    const { victim } = await resetMember('Người Thử Nhiều Lần', 'mat-khau-A-dat-6');
    const invite = await inviteFrom(adminB);
    // Lỗi không phải một lần đoán (thiếu, quá ngắn, trùng mật khẩu hiện tại) không ăn vào hạn mức
    for (let i = 0; i < 12; i++) {
      await expectStatus(server, 409, 'POST', `/api/invites/accept/${invite}`, { as: victim });
      await expectStatus(server, 400, 'POST', `/api/invites/accept/${invite}`, { as: victim, body: { new_password: 'ngan' } });
      await expectStatus(server, 400, 'POST', `/api/invites/accept/${invite}`, { as: victim, body: { new_password: 'du-dai-nhung-thieu-hien-tai' } });
    }
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await call(server, 'POST', `/api/invites/accept/${invite}`, {
        as: victim, body: { current_password: `doan-sai-${i}`, new_password: 'mat-khau-moi-cua-ke-doan' },
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(400), 429]);
    // Yêu cầu không mang mật khẩu vẫn tới được handler (409 chứ không phải 429)
    await expectStatus(server, 409, 'POST', `/api/invites/accept/${invite}`, { as: victim });
  });
});

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, call, register, joinByInvite, TestServer, Registered } from './helpers/harness';
import {
  buildWorld, expectStatus, assertNoLeak, expectFamilyUntouched, peopleOf, World, A_MARK, B_MARK,
} from './helpers/world';

// Cách ly giữa hai gia đình cho: người dùng, cây và quan hệ, yêu cầu quan hệ, nhánh, link chia sẻ,
// thông báo. Người của A không đọc, không sửa được gì của B (và ngược lại), kể cả khi biết id.

let server: TestServer;
let w: World;

/** Những thứ có sẵn ở mỗi bên, tạo bằng chính API của bên đó. */
interface Stuff {
  managedId: string;      // hồ sơ người thân chưa có đăng nhập
  relationshipId: string; // quan hệ admin → member
  requestId: string;      // yêu cầu quan hệ đang chờ: other → member
  notificationId: string; // thông báo sinh ra từ yêu cầu đó (của member)
  nodeId: string;         // node của member trên cây
  branchId: string;
  share: { id: string; token: string };
  inviteId: string;
}
let a: Stuff;
let b: Stuff;
/** Mọi chuỗi mà phản hồi cho người của A không được chứa. */
let bSecrets: string[];
let aSecrets: string[];

const one = <T>(sql: string, ...params: unknown[]): T => {
  const db = server.openDb();
  try { return db.prepare(sql).get(...params) as T; } finally { db.close(); }
};

async function makeStuff(side: World['A'], mark: string): Promise<Stuff> {
  const relative = await expectStatus(server, 201, 'POST', '/api/family/relatives', {
    as: side.admin, body: { name: `Cụ ${mark}`, relation_type: 'cha' },
  });
  const request = await expectStatus(server, 201, 'POST', '/api/family/requests', {
    as: side.other, body: { to_user_id: side.member.id, relation_type: 'anh họ', message: `lời nhắn ${mark}` },
  });
  const branch = await expectStatus(server, 201, 'POST', '/api/branches', {
    as: side.admin, body: { name: `Nhánh ${mark}`, description: `mô tả ${mark}`, root_user_id: side.admin.id },
  });
  const share = await expectStatus(server, 201, 'POST', '/api/shares', {
    as: side.admin, body: { title: `Link ${mark}` },
  });
  const invite = await expectStatus(server, 201, 'POST', '/api/invites', {
    as: side.admin, body: { invitee_name: `Khách ${mark}`, message: `mời ${mark}` },
  });
  return {
    managedId: relative.body.user_id,
    relationshipId: one<{ id: string }>(
      'SELECT id FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ?',
      side.family.id, side.admin.id, side.member.id).id,
    requestId: request.body.id,
    notificationId: one<{ id: string }>(
      'SELECT id FROM notifications WHERE family_id = ? AND user_id = ?', side.family.id, side.member.id).id,
    nodeId: one<{ id: string }>(
      'SELECT id FROM family_nodes WHERE family_id = ? AND user_id = ?', side.family.id, side.member.id).id,
    branchId: branch.body.id,
    share: share.body,
    inviteId: invite.body.id,
  };
}

const secretsOf = (side: World['A'], stuff: Stuff, mark: string): string[] => [
  mark, side.family.id, ...peopleOf(side), stuff.managedId, stuff.relationshipId, stuff.requestId,
  stuff.notificationId, stuff.nodeId, stuff.branchId, stuff.share.id, stuff.share.token, stuff.inviteId,
];

before(async () => {
  server = await startServer();
  w = await buildWorld(server);
  a = await makeStuff(w.A, A_MARK);
  b = await makeStuff(w.B, B_MARK);
  aSecrets = secretsOf(w.A, a, A_MARK);
  bSecrets = secretsOf(w.B, b, B_MARK);
});
after(async () => { await server?.stop(); });

const LISTS = [
  '/api/users', `/api/users?q=${encodeURIComponent('BBB')}`, '/api/users?q=', '/api/family/tree',
  '/api/family/requests', '/api/branches', '/api/shares', '/api/notifications', '/api/invites',
];

describe('người của A đọc', () => {
  test('mọi danh sách chỉ có dữ liệu của A, kể cả với admin của A và người ở cả hai nhà đang mở A', async () => {
    for (const actor of [w.A.admin, w.A.member, w.A.other, w.bothInA]) {
      for (const route of LISTS) {
        const res = await expectStatus(server, 200, 'GET', route, { as: actor });
        assertNoLeak(res, bSecrets, `${actor.name} GET ${route}`);
      }
    }
  });

  test('danh sách của A có đúng người của A (phép thử ở trên không rỗng một cách vô nghĩa)', async () => {
    const res = await expectStatus(server, 200, 'GET', '/api/users', { as: w.A.member });
    const ids = (res.body as { id: string }[]).map(u => u.id).sort();
    assert.deepEqual(ids, [...peopleOf(w.A), a.managedId, w.bothInA.id].sort());
    const tree = await expectStatus(server, 200, 'GET', '/api/family/tree', { as: w.A.admin });
    assert.equal(tree.body.nodes.length, 5);
    assert.ok(tree.text.includes(A_MARK));
  });

  test('hồ sơ của người B theo id trả 404, y như một id không tồn tại', async () => {
    const missing = await expectStatus(server, 404, 'GET', '/api/users/khong-co-ai-nhu-the', { as: w.A.admin });
    for (const actor of [w.A.admin, w.A.member, w.bothInA]) {
      for (const id of [...peopleOf(w.B), b.managedId]) {
        // người ở cả hai nhà đang mở A cũng không lấy được hồ sơ B qua token A
        const res = await expectStatus(server, 404, 'GET', `/api/users/${id}`, { as: actor });
        assert.equal(res.text, missing.text);
      }
    }
  });

  test('suy quan hệ họ hàng không nhận id của B', async () => {
    for (const actor of [w.A.admin, w.A.member]) {
      const direct = await expectStatus(server, 404, 'GET', `/api/family/infer/${w.B.member.id}`, { as: actor });
      assertNoLeak(direct, bSecrets, 'infer');
      for (const [from, to] of [[w.A.admin.id, w.B.member.id], [w.B.admin.id, w.A.member.id], [w.B.admin.id, w.B.member.id]]) {
        const res = await expectStatus(server, 404, 'GET', `/api/family/infer-between?from=${from}&to=${to}`, { as: actor });
        assertNoLeak(res, bSecrets, 'infer-between');
      }
      const between = await expectStatus(server, 200, 'GET', `/api/family/relationships/between/${w.B.member.id}`, { as: actor });
      assert.deepEqual(between.body, []);
    }
  });

  test('trong chính gia đình mình thì suy quan hệ vẫn chạy', async () => {
    const res = await expectStatus(server, 200, 'GET',
      `/api/family/infer-between?from=${w.A.admin.id}&to=${w.A.member.id}`, { as: w.A.other });
    assert.ok(res.body.term, res.text);
    assert.ok(res.body.toName.includes(A_MARK));
  });
});

describe('người của A ghi vào B', () => {
  test('admin của A không sửa, xoá, đổi vai trò, gỡ hay đặt lại mật khẩu được người của B', async () => {
    const admin = w.A.admin;
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      const target = w.B.member.id;
      await expectStatus(server, 404, 'PUT', `/api/users/${target}`, { as: admin, body: { name: 'bị đổi tên' } });
      await expectStatus(server, 404, 'PUT', `/api/users/${b.managedId}`, { as: admin, body: { name: 'bị đổi tên' } });
      await expectStatus(server, 404, 'POST', `/api/users/${target}/avatar`, { as: admin });
      await expectStatus(server, 404, 'POST', `/api/users/${target}/cover`, { as: admin });
      await expectStatus(server, 404, 'PUT', `/api/users/${target}/role`, {
        as: admin, body: { role: 'admin', admin_password: admin.password },
      });
      await expectStatus(server, 404, 'PUT', `/api/users/${w.B.admin.id}/role`, { as: admin, body: { role: 'member' } });
      await expectStatus(server, 404, 'DELETE', `/api/users/${target}`, { as: admin, body: { admin_password: admin.password } });
      await expectStatus(server, 404, 'DELETE', `/api/users/${target}/membership`, { as: admin });
      await expectStatus(server, 404, 'POST', '/api/auth/reset-password', {
        as: admin, body: { user_id: target, new_password: 'mat-khau-moi-123', admin_password: admin.password },
      });
      await expectStatus(server, 404, 'PUT', `/api/family/relatives/${b.managedId}/credentials`, {
        as: admin, body: { email: 'chiem@example.test', password: 'mat-khau-moi-123' },
      });
    });
    // Mật khẩu của người B vẫn dùng được
    const login = await call(server, 'POST', '/api/auth/login', {
      body: { email: w.B.member.email, password: w.B.member.password }, headers: { 'X-Forwarded-For': w.B.member.ip },
    });
    assert.equal(login.status, 200, login.text);
  });

  test('không khai, sửa, xoá được quan hệ; không gửi, nhận, từ chối được yêu cầu của B', async () => {
    for (const actor of [w.A.admin, w.A.member, w.bothInA]) {
      await expectFamilyUntouched(server, w.B.family.id, async () => {
        await expectFamilyUntouched(server, w.A.family.id, async () => {
          for (const [user_id, related_user_id] of [
            [actor.id, w.B.member.id], [w.B.member.id, actor.id], [w.B.admin.id, w.B.other.id],
          ]) {
            await expectStatus(server, 404, 'POST', '/api/family/relationships', {
              as: actor, body: { user_id, related_user_id, relation_type: 'con' },
            });
          }
          await expectStatus(server, 404, 'POST', '/api/family/requests', {
            as: actor, body: { to_user_id: w.B.member.id, relation_type: 'anh' },
          });
        });
        await expectStatus(server, 404, 'PUT', `/api/family/relationships/${b.relationshipId}`, {
          as: actor, body: { relation_type: 'cháu' },
        });
        await expectStatus(server, 404, 'DELETE', `/api/family/relationships/id/${b.relationshipId}`, { as: actor });
        await expectStatus(server, 404, 'DELETE', `/api/family/relationships/${w.B.admin.id}/${w.B.member.id}`, { as: actor });
        await expectStatus(server, 404, 'PUT', `/api/family/requests/${b.requestId}/accept`, { as: actor });
        await expectStatus(server, 404, 'PUT', `/api/family/requests/${b.requestId}/reject`, { as: actor });
      });
    }
  });

  test('không sửa được node của B, và không gắn được node của A vào node của B', async () => {
    const aAdminNode = one<{ id: string }>(
      'SELECT id FROM family_nodes WHERE family_id = ? AND user_id = ?', w.A.family.id, w.A.admin.id).id;
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectFamilyUntouched(server, w.A.family.id, async () => {
        for (const actor of [w.A.admin, w.A.member]) {
          await expectStatus(server, 404, 'PUT', `/api/family/nodes/${b.nodeId}`, { as: actor, body: { pos_x: 1, pos_y: 2 } });
          await expectStatus(server, 404, 'PUT', `/api/family/nodes/${b.nodeId}/generation`, { as: actor, body: { generation: 3 } });
        }
        await expectStatus(server, 404, 'PUT', `/api/family/nodes/${aAdminNode}/generation`, {
          as: w.A.admin, body: { parent_node_id: b.nodeId },
        });
        await expectStatus(server, 404, 'PUT', `/api/family/nodes/${aAdminNode}/generation`, {
          as: w.A.admin, body: { spouse_node_id: b.nodeId },
        });
      });
    });
  });

  test('nhánh: không lấy người B làm gốc, không sửa, không xoá nhánh của B', async () => {
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectFamilyUntouched(server, w.A.family.id, async () => {
        for (const actor of [w.A.admin, w.bothInA]) {
          await expectStatus(server, 404, 'POST', '/api/branches', {
            as: actor, body: { name: 'nhánh lạc', root_user_id: w.B.member.id },
          });
          await expectStatus(server, 404, 'PUT', `/api/branches/${b.branchId}`, { as: actor, body: { name: 'bị sửa' } });
          await expectStatus(server, 404, 'DELETE', `/api/branches/${b.branchId}`, { as: actor });
        }
        await expectStatus(server, 404, 'PUT', `/api/branches/${a.branchId}`, {
          as: w.A.admin, body: { root_user_id: w.B.member.id },
        });
      });
    });
  });

  test('link chia sẻ, lời mời, thông báo của B: không thu hồi, không dùng nhánh của B, không đánh dấu đã đọc', async () => {
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectFamilyUntouched(server, w.A.family.id, async () => {
        for (const actor of [w.A.admin, w.bothInA]) {
          await expectStatus(server, 403, 'POST', '/api/shares', { as: actor, body: { branch_id: b.branchId } });
          await expectStatus(server, 404, 'DELETE', `/api/shares/${b.share.id}`, { as: actor });
          await expectStatus(server, 404, 'DELETE', `/api/invites/${b.inviteId}`, { as: actor });
        }
      });
      // Các route "đánh dấu đã đọc" trả 200 dù không khớp dòng nào: ảnh chụp DB mới là bằng chứng
      await expectStatus(server, 200, 'PUT', `/api/notifications/${b.notificationId}/read`, { as: w.A.admin });
      await expectStatus(server, 200, 'PUT', '/api/notifications/read-all', { as: w.A.member });
    });
  });
});

describe('link chia sẻ công khai', () => {
  test('link của B chỉ mở cây của B, link của A chỉ mở cây của A', async () => {
    const viewB = await expectStatus(server, 200, 'GET', `/api/shares/view/${b.share.token}`);
    assert.ok(viewB.text.includes(B_MARK));
    assertNoLeak(viewB, [A_MARK, w.A.family.id, ...peopleOf(w.A), a.managedId, a.nodeId], 'link của B');
    const viewA = await expectStatus(server, 200, 'GET', `/api/shares/view/${a.share.token}`);
    assert.ok(viewA.text.includes(A_MARK));
    assertNoLeak(viewA, [B_MARK, w.B.family.id, ...peopleOf(w.B), b.managedId, b.nodeId], 'link của A');
  });

  test('link của người đã rời gia đình ngừng phục vụ', async () => {
    const guest = await joinByInvite(server, w.B.admin, await register(server, `Khách tạm ${B_MARK}`), 'em');
    const share = await expectStatus(server, 201, 'POST', '/api/shares', { as: guest, body: { title: 'link tạm' } });
    await expectStatus(server, 200, 'GET', `/api/shares/view/${share.body.token}`);
    await expectStatus(server, 200, 'DELETE', `/api/users/${guest.id}/membership`, { as: w.B.admin });
    const gone = await expectStatus(server, 410, 'GET', `/api/shares/view/${share.body.token}`);
    assertNoLeak(gone, [B_MARK, ...peopleOf(w.B)], 'link của người đã rời');
  });
});

describe('người ở cả hai gia đình', () => {
  test('mỗi token chỉ thấy người và cây của gia đình nó mở', async () => {
    const inA = await expectStatus(server, 200, 'GET', '/api/users', { as: w.bothInA });
    const inB = await expectStatus(server, 200, 'GET', '/api/users', { as: w.bothInB });
    assertNoLeak(inA, bSecrets, 'token A');
    assertNoLeak(inB, aSecrets, 'token B');
    assert.ok(inA.text.includes(A_MARK) && inB.text.includes(B_MARK));
  });

  test('quan hệ khai ở A không hiện ở B', async () => {
    // admin của A ghi thẳng: người ở cả hai nhà là "em" của admin A
    await expectStatus(server, 201, 'POST', '/api/family/relationships', {
      as: w.A.admin, body: { user_id: w.A.admin.id, related_user_id: w.bothInA.id, relation_type: 'em' },
    });
    const treeA = await expectStatus(server, 200, 'GET', '/api/family/tree', { as: w.bothInA });
    assert.ok(treeA.body.edges.some((e: { related_user_id: string }) => e.related_user_id === w.bothInA.id));
    const treeB = await expectStatus(server, 200, 'GET', '/api/family/tree', { as: w.bothInB });
    assertNoLeak(treeB, aSecrets, 'cây của B');
    assert.deepEqual(treeB.body.edges, []);
    assert.deepEqual(treeB.body.nodes.map((n: { user_id: string }) => n.user_id), [w.bothInB.id]);
    const infer = await expectStatus(server, 404, 'GET', `/api/family/infer/${w.A.admin.id}`, { as: w.bothInB });
    assertNoLeak(infer, aSecrets, 'infer từ B sang A');
  });

  test('thông báo sinh ở A chỉ hiện và chỉ đánh dấu đã đọc được khi đang mở A', async () => {
    await expectStatus(server, 201, 'POST', '/api/family/requests', {
      as: w.A.member, body: { to_user_id: w.bothInA.id, relation_type: 'chú', message: `xin chào ${A_MARK}` },
    });
    const inA = await expectStatus(server, 200, 'GET', '/api/notifications', { as: w.bothInA });
    assert.equal(inA.body.length, 1);
    const inB = await expectStatus(server, 200, 'GET', '/api/notifications', { as: w.bothInB });
    assert.deepEqual(inB.body, []);
    const requests = await expectStatus(server, 200, 'GET', '/api/family/requests', { as: w.bothInB });
    assert.deepEqual(requests.body, { received: [], sent: [] });

    await expectStatus(server, 200, 'PUT', '/api/notifications/read-all', { as: w.bothInB });
    await expectStatus(server, 200, 'PUT', `/api/notifications/${inA.body[0].id}/read`, { as: w.bothInB });
    assert.equal(one<{ read: number }>('SELECT read FROM notifications WHERE id = ?', inA.body[0].id).read, 0);
    await expectStatus(server, 200, 'PUT', `/api/notifications/${inA.body[0].id}/read`, { as: w.bothInA });
    assert.equal(one<{ read: number }>('SELECT read FROM notifications WHERE id = ?', inA.body[0].id).read, 1);
  });

  test('hồ sơ người thân tạo ở A thuộc về A, không theo người tạo sang B', async () => {
    const created = await expectStatus(server, 201, 'POST', '/api/family/children', {
      as: w.bothInA, body: { name: `Bé ${A_MARK}`, relation_type: 'con trai' },
    });
    const childId = created.body.child_id as string;
    await expectStatus(server, 200, 'GET', `/api/users/${childId}`, { as: w.bothInA });
    await expectStatus(server, 404, 'GET', `/api/users/${childId}`, { as: w.bothInB });
    await expectStatus(server, 404, 'PUT', `/api/users/${childId}`, { as: w.bothInB, body: { name: 'sửa từ B' } });
    const listB = await expectStatus(server, 200, 'GET', '/api/users', { as: w.B.admin });
    assertNoLeak(listB, [childId, A_MARK], 'danh sách của B');
  });
});

describe('trong một gia đình', () => {
  test('yêu cầu quan hệ: người nhận thấy, chấp nhận, quan hệ hiện trên cây, người gửi được báo', async () => {
    const received = await expectStatus(server, 200, 'GET', '/api/family/requests', { as: w.A.member });
    assert.ok(received.body.received.some((r: { id: string }) => r.id === a.requestId));
    // người ngoài cuộc (không phải người nhận, không phải admin) không trả lời hộ được
    await expectStatus(server, 403, 'PUT', `/api/family/requests/${a.requestId}/accept`, { as: w.bothInA });
    await expectStatus(server, 200, 'PUT', `/api/family/requests/${a.requestId}/accept`, { as: w.A.member });
    await expectStatus(server, 400, 'PUT', `/api/family/requests/${a.requestId}/accept`, { as: w.A.member });
    const tree = await expectStatus(server, 200, 'GET', '/api/family/tree', { as: w.A.admin });
    assert.ok(tree.body.edges.some((e: { user_id: string; related_user_id: string; relation_type: string }) =>
      e.user_id === w.A.other.id && e.related_user_id === w.A.member.id && e.relation_type === 'anh họ'));
    const notes = await expectStatus(server, 200, 'GET', '/api/notifications', { as: w.A.other });
    assert.ok(notes.body.some((n: { type: string }) => n.type === 'relation_accepted'));
  });

  test('admin gia đình thấy email và only_this_family; thành viên thường thì không', async () => {
    const asAdmin = await expectStatus(server, 200, 'GET', '/api/users', { as: w.A.admin });
    const row = (id: string) => (asAdmin.body as Record<string, unknown>[]).find(u => u.id === id)!;
    assert.equal(row(w.A.member.id).email, w.A.member.email);
    assert.equal(row(w.A.member.id).only_this_family, 1);
    assert.equal(row(w.bothInA.id).only_this_family, 0);
    assert.equal(row(w.A.admin.id).role, 'admin');
    assert.equal(row(w.A.member.id).role, 'member');
    const asMember = await expectStatus(server, 200, 'GET', '/api/users', { as: w.A.member });
    assert.equal(asMember.text.includes(w.A.other.email), false);
    assert.equal(asMember.text.includes('"password'), false);
  });

  test('admin gia đình không với được sang gia đình khác qua tài khoản ở cả hai nhà', async () => {
    const admin = w.A.admin;
    const both = w.bothInA.id;
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectStatus(server, 409, 'POST', '/api/auth/reset-password', {
        as: admin, body: { user_id: both, new_password: 'mat-khau-moi-123', admin_password: admin.password },
      });
      await expectStatus(server, 409, 'DELETE', `/api/users/${both}`, { as: admin, body: { admin_password: admin.password } });
      await expectStatus(server, 403, 'PUT', `/api/users/${both}`, { as: admin, body: { name: 'bị admin A đổi tên' } });
      const profile = await expectStatus(server, 200, 'GET', `/api/users/${both}`, { as: admin });
      assert.equal('email' in profile.body, false, 'admin A không được thấy email của người còn ở gia đình khác');
    });
  });

  test('admin đặt lại mật khẩu, đổi vai trò, sửa hồ sơ được cho tài khoản chỉ ở gia đình mình', async () => {
    const admin = w.A.admin;
    await expectStatus(server, 200, 'PUT', `/api/users/${w.A.other.id}`, { as: admin, body: { bio: `tiểu sử ${A_MARK}` } });
    await expectStatus(server, 200, 'PUT', `/api/users/${w.A.other.id}/role`, {
      as: admin, body: { role: 'admin', admin_password: admin.password },
    });
    assert.equal((await call(server, 'GET', '/api/auth/me', { as: w.A.other })).body.role, 'admin');
    // vai trò ở A không cho quyền gì ở B
    await expectStatus(server, 404, 'DELETE', `/api/users/${w.B.other.id}/membership`, { as: w.A.other });
    await expectStatus(server, 200, 'PUT', `/api/users/${w.A.other.id}/role`, { as: admin, body: { role: 'member' } });
    await expectStatus(server, 400, 'PUT', `/api/users/${admin.id}/role`, { as: admin, body: { role: 'member' } });

    await expectStatus(server, 200, 'POST', '/api/auth/reset-password', {
      as: admin, body: { user_id: w.A.other.id, new_password: 'mat-khau-moi-123', admin_password: admin.password },
    });
    await expectStatus(server, 401, 'GET', '/api/users', { as: w.A.other }); // phiên cũ của họ hết hiệu lực
  });

  test('cấp đăng nhập cho hồ sơ người thân: người tạo hoặc admin của gia đình đó', async () => {
    await expectStatus(server, 403, 'PUT', `/api/family/relatives/${a.managedId}/credentials`, {
      as: w.A.member, body: { email: 'cu.a@example.test', password: 'mat-khau-moi-123' },
    });
    await expectStatus(server, 200, 'PUT', `/api/family/relatives/${a.managedId}/credentials`, {
      as: w.A.admin, body: { email: 'cu.a@example.test', password: 'mat-khau-moi-123' },
    });
    const login = await call(server, 'POST', '/api/auth/login', { body: { email: 'cu.a@example.test', password: 'mat-khau-moi-123' } });
    assert.equal(login.status, 200, login.text);
    assert.equal(login.body.user.family_id, w.A.family.id);
  });

  test('gỡ khỏi gia đình: mất quyền ở gia đình đó, mất chỗ trên cây, tài khoản và gia đình kia còn nguyên', async () => {
    const both: Registered = w.bothInA;
    await expectStatus(server, 400, 'DELETE', `/api/users/${w.A.admin.id}/membership`, { as: w.A.admin });
    await expectStatus(server, 403, 'DELETE', `/api/users/${both.id}/membership`, { as: w.A.member });
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectStatus(server, 200, 'DELETE', `/api/users/${both.id}/membership`, { as: w.A.admin });
    });
    const refused = await expectStatus(server, 403, 'GET', '/api/users', { as: both });
    assert.equal(refused.body.code, 'family_required');
    await expectStatus(server, 200, 'GET', '/api/users', { as: w.bothInB });

    const tree = await expectStatus(server, 200, 'GET', '/api/family/tree', { as: w.A.admin });
    assert.equal(tree.text.includes(both.id), false, 'người đã bị gỡ còn hiện trên cây của A');
    const users = await expectStatus(server, 200, 'GET', '/api/users', { as: w.A.admin });
    assert.equal(users.text.includes(both.id), false);
    // yêu cầu quan hệ đang chờ gửi tới họ không còn treo ở phía người gửi
    const requests = await expectStatus(server, 200, 'GET', '/api/family/requests', { as: w.A.member });
    assert.equal(requests.text.includes(both.id), false);
    // hồ sơ con họ tạo ở A được admin tiếp quản chứ không mồ côi
    const orphan = one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM users u JOIN family_members m ON m.user_id = u.id
       WHERE m.family_id = ? AND u.managed_by = ?`, w.A.family.id, both.id);
    assert.equal(orphan.n, 0);
  });

  test('xoá hẳn tài khoản chỉ ở gia đình mình: cần mật khẩu admin, không đụng gia đình khác', async () => {
    const admin = w.A.admin;
    await expectStatus(server, 400, 'DELETE', `/api/users/${w.A.other.id}`, { as: admin, body: { admin_password: 'sai-mat-khau' } });
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectStatus(server, 200, 'DELETE', `/api/users/${w.A.other.id}`, { as: admin, body: { admin_password: admin.password } });
    });
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE id = ?', w.A.other.id).n, 0);
    await expectStatus(server, 400, 'DELETE', `/api/users/${admin.id}`, { as: admin, body: { admin_password: admin.password } });
  });
});

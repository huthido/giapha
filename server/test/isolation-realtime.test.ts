import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  startServer, register, joinByInvite, switchFamily, connectSocket, settle,
  TestServer, TestSocket, Registered,
} from './helpers/harness';
import {
  buildWorld, expectStatus, assertNoLeak, expectFamilyUntouched, peopleOf, World, A_MARK, B_MARK,
} from './helpers/world';

// Cách ly giữa hai gia đình cho: hội thoại, tin nhắn, cuộc gọi, thông báo đẩy qua socket, cập nhật
// cây, trạng thái trực tuyến. Socket mở đúng gia đình ghi trong token của nó.

let server: TestServer;
let w: World;
/** Người thứ hai ở cả hai gia đình (để có một cặp "cùng ở cả A lẫn B"). */
let twinA: Registered;
let twinB: Registered;

interface Chat { directId: string; groupId: string; messageId: string }
let a: Chat;
let b: Chat;
let bSecrets: string[];

const sockets: TestSocket[] = [];
async function open(actor: Registered): Promise<TestSocket> {
  const s = await connectSocket(server, actor);
  sockets.push(s);
  return s;
}

const one = <T>(sql: string, ...params: unknown[]): T => {
  const db = server.openDb();
  try { return db.prepare(sql).get(...params) as T; } finally { db.close(); }
};

interface Ack { ok: boolean; error?: string; message?: { id: string } }
const send = (s: TestSocket, convId: string, content: string): Promise<Ack> =>
  s.socket.timeout(3000).emitWithAck('send-message', { convId, content });

async function makeChat(side: World['A'], extra: Registered[], mark: string): Promise<Chat> {
  const direct = await expectStatus(server, 201, 'POST', '/api/conversations', {
    as: side.admin, body: { memberIds: [side.member.id] },
  });
  const group = await expectStatus(server, 201, 'POST', '/api/conversations', {
    as: side.admin, body: { type: 'group', name: `Nhóm ${mark}`, memberIds: [side.member.id, side.other.id, ...extra.map(e => e.id)] },
  });
  const message = await expectStatus(server, 201, 'POST', `/api/conversations/${group.body.id}/messages`, {
    as: side.admin, body: { content: `Tin nhắn ${mark}` },
  });
  await expectStatus(server, 201, 'POST', `/api/conversations/${direct.body.id}/messages`, {
    as: side.member, body: { content: `Tin riêng ${mark}` },
  });
  return { directId: direct.body.id, groupId: group.body.id, messageId: message.body.id };
}

before(async () => {
  server = await startServer();
  w = await buildWorld(server);
  const twin = await register(server, 'Người Thứ Hai Ở Cả Hai Nhà');
  const inA = await joinByInvite(server, w.A.admin, twin);
  const inB = await joinByInvite(server, w.B.admin, inA);
  twinA = await switchFamily(server, inB, w.A.family.id);
  twinB = await switchFamily(server, inB, w.B.family.id);
  a = await makeChat(w.A, [w.bothInA, twinA], A_MARK);
  b = await makeChat(w.B, [w.bothInB, twinB], B_MARK);
  bSecrets = [B_MARK, w.B.family.id, ...peopleOf(w.B), b.directId, b.groupId, b.messageId];
});
after(async () => {
  for (const s of sockets) s.close();
  await server?.stop();
});

describe('hội thoại và tin nhắn qua REST', () => {
  test('danh sách hội thoại chỉ có hội thoại của gia đình đang mở', async () => {
    for (const actor of [w.A.admin, w.A.member, w.bothInA, twinA]) {
      const res = await expectStatus(server, 200, 'GET', '/api/conversations', { as: actor });
      assertNoLeak(res, bSecrets, `${actor.name} GET /conversations`);
    }
    const inA = await expectStatus(server, 200, 'GET', '/api/conversations', { as: w.bothInA });
    const inB = await expectStatus(server, 200, 'GET', '/api/conversations', { as: w.bothInB });
    assert.deepEqual(inA.body.map((c: { id: string }) => c.id), [a.groupId]);
    assert.deepEqual(inB.body.map((c: { id: string }) => c.id), [b.groupId]);
  });

  test('không tạo được hội thoại với người của gia đình khác; câu trả lời y như id không tồn tại', async () => {
    const missing = await expectStatus(server, 400, 'POST', '/api/conversations', {
      as: w.A.admin, body: { memberIds: ['khong-co-ai-nhu-the'] },
    });
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectFamilyUntouched(server, w.A.family.id, async () => {
        for (const actor of [w.A.admin, w.A.member, w.bothInA]) {
          const direct = await expectStatus(server, 400, 'POST', '/api/conversations', {
            as: actor, body: { memberIds: [w.B.member.id] },
          });
          assert.equal(direct.text, missing.text);
          const group = await expectStatus(server, 400, 'POST', '/api/conversations', {
            as: actor, body: { type: 'group', name: 'nhóm lẫn', memberIds: [w.A.other.id, w.B.member.id] },
          });
          assertNoLeak(group, bSecrets, 'tạo nhóm lẫn người B');
        }
      });
    });
  });

  test('không đọc, không gửi được vào hội thoại của B — kể cả người CÓ trong hội thoại đó nhưng đang mở A', async () => {
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      for (const actor of [w.A.admin, w.A.member, w.bothInA, twinA]) {
        for (const conv of [b.groupId, b.directId]) {
          const read = await expectStatus(server, 403, 'GET', `/api/conversations/${conv}/messages`, { as: actor });
          assertNoLeak(read, bSecrets, 'đọc tin nhắn của B');
          await expectStatus(server, 403, 'POST', `/api/conversations/${conv}/messages`, { as: actor, body: { content: 'chen vào' } });
        }
      }
    });
    // cùng người đó, mở đúng gia đình B thì đọc được
    const ok = await expectStatus(server, 200, 'GET', `/api/conversations/${b.groupId}/messages`, { as: w.bothInB });
    assert.ok(ok.text.includes(B_MARK));
  });

  test('hai người cùng ở cả hai nhà có hai hội thoại riêng tách hẳn nhau', async () => {
    const inA = await expectStatus(server, 201, 'POST', '/api/conversations', { as: w.bothInA, body: { memberIds: [twinA.id] } });
    const inB = await expectStatus(server, 201, 'POST', '/api/conversations', { as: w.bothInB, body: { memberIds: [twinB.id] } });
    assert.notEqual(inA.body.id, inB.body.id, 'hội thoại riêng ở B dùng lại hội thoại của A');
    await expectStatus(server, 201, 'POST', `/api/conversations/${inA.body.id}/messages`, { as: w.bothInA, body: { content: `chuyện nhà ${A_MARK}` } });
    await expectStatus(server, 201, 'POST', `/api/conversations/${inB.body.id}/messages`, { as: twinB, body: { content: `chuyện nhà ${B_MARK}` } });
    const again = await expectStatus(server, 200, 'POST', '/api/conversations', { as: twinB, body: { memberIds: [w.bothInB.id] } });
    assert.equal(again.body.id, inB.body.id);
    const readA = await expectStatus(server, 200, 'GET', `/api/conversations/${inA.body.id}/messages`, { as: twinA });
    assertNoLeak(readA, [B_MARK], 'hội thoại riêng ở A');
    await expectStatus(server, 403, 'GET', `/api/conversations/${inB.body.id}/messages`, { as: twinA });
    bSecrets.push(inB.body.id);
  });
});

describe('socket', () => {
  let aMember: TestSocket;
  let aAdmin: TestSocket;
  let bMember: TestSocket;
  let bAdmin: TestSocket;
  let bothA: TestSocket;
  let bothB: TestSocket;
  let outsider: TestSocket;
  let aSide: TestSocket[];

  /** Không socket nào của phía A (kể cả người ở cả hai nhà đang mở A) nhận được sự kiện mang dấu của B. */
  const assertANeverSawB = (what: string) => {
    for (const s of [...aSide, outsider]) {
      for (const e of s.events) {
        // Server báo "cuộc gọi đã hết hạn" cho CHÍNH socket vừa bấm nghe sai: `from` chỉ lặp lại id mà
        // socket đó tự gửi lên, và câu trả lời y hệt khi không có cuộc gọi nào (phép thử cuộc gọi kiểm điều này).
        // Tương tự với 'unavailable': server từ chối cuộc gọi mà socket đó vừa bấm.
        const reason = e.event === 'call-ended' ? (e.args[0] as { reason?: string } | undefined)?.reason : undefined;
        if (reason === 'expired' || reason === 'unavailable') continue;
        const text = JSON.stringify(e.args);
        for (const secret of bSecrets) {
          assert.equal(text.includes(secret), false, `${what}: socket phía A nhận "${e.event}" chứa "${secret}": ${text.slice(0, 300)}`);
        }
      }
    }
  };

  before(async () => {
    aMember = await open(w.A.member);
    aAdmin = await open(w.A.admin);
    bMember = await open(w.B.member);
    bAdmin = await open(w.B.admin);
    bothA = await open(w.bothInA);
    bothB = await open(w.bothInB);
    outsider = await open(w.outsider);
    aSide = [aMember, aAdmin, bothA];
    // Ai cũng THỬ vào mọi hội thoại của cả hai bên; server chỉ cho vào hội thoại của gia đình socket đang mở
    for (const s of [aMember, aAdmin, bMember, bAdmin, bothA, bothB, outsider]) {
      for (const conv of [a.groupId, a.directId, b.groupId, b.directId]) s.socket.emit('join-conversation', conv);
    }
    await settle();
  });

  test('tin nhắn của B chỉ tới socket đang mở B', async () => {
    const ack = await send(bAdmin, b.groupId, `Tin qua socket ${B_MARK}`);
    assert.equal(ack.ok, true, JSON.stringify(ack));
    await bMember.waitFor('new-message');
    await bothB.waitFor('new-message');
    await settle();
    for (const s of [...aSide, outsider]) assert.deepEqual(s.received('new-message'), []);
    assertANeverSawB('tin nhắn của B');
  });

  test('người của A không gửi, không báo đang gõ, không đánh dấu đã đọc được trong hội thoại của B', async () => {
    const typingBefore = bMember.received('user-typing').length;
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      for (const s of aSide) {
        for (const conv of [b.groupId, b.directId]) {
          const ack = await send(s, conv, 'chen vào từ A');
          assert.equal(ack.ok, false);
          s.socket.emit('typing', { convId: conv });
          s.socket.emit('stop-typing', { convId: conv });
          s.socket.emit('mark-read', conv);
        }
      }
      const fromOutsider = await send(outsider, b.groupId, 'chen vào từ ngoài');
      assert.equal(fromOutsider.ok, false);
      await settle();
    });
    assert.equal(bMember.received('user-typing').length, typingBefore);
    assert.deepEqual(bMember.received('messages-read'), []);
  });

  test('trong cùng gia đình thì chat vẫn chạy: gửi, nhận, báo đang gõ', async () => {
    const ack = await send(aAdmin, a.groupId, `Chào cả nhà ${A_MARK}`);
    assert.equal(ack.ok, true, JSON.stringify(ack));
    const [message] = await aMember.waitFor('new-message') as [{ content: string }];
    assert.ok(message.content.includes(A_MARK));
    await bothA.waitFor('new-message');
    aMember.socket.emit('typing', { convId: a.groupId });
    await aAdmin.waitFor('user-typing');
    await settle();
    for (const s of [bMember, bAdmin, bothB]) {
      assert.equal(s.received('new-message').some(args => JSON.stringify(args).includes(A_MARK)), false);
      assert.deepEqual(s.received('user-typing'), []);
    }
  });

  test('cuộc gọi: người của A không gọi được người của B; chuông chỉ tới socket đang mở đúng gia đình', async () => {
    // từ A gọi sang B, dùng cả hội thoại của B lẫn hội thoại của A
    for (const conv of [b.groupId, b.directId, a.groupId]) {
      aAdmin.socket.emit('call-user', { to: w.B.member.id, convId: conv, type: 'video' });
      bothA.socket.emit('call-user', { to: w.B.member.id, convId: conv, type: 'audio' });
    }
    await settle();
    assert.deepEqual(bMember.received('incoming-call'), []);
    // người gọi được báo ngay là không gọi được, cùng một câu cho mọi lý do (kể cả id không tồn tại)
    aAdmin.socket.emit('call-user', { to: 'khong-co-ai-nhu-the', convId: a.groupId, type: 'audio' });
    await settle();
    assert.deepEqual(aAdmin.received('call-ended'), [
      ...[b.groupId, b.directId, a.groupId].map(() => [{ from: w.B.member.id, reason: 'unavailable' }]),
      [{ from: 'khong-co-ai-nhu-the', reason: 'unavailable' }],
    ]);

    // admin B gọi người ở cả hai nhà trong nhóm của B: chỉ socket đang mở B của họ đổ chuông
    bAdmin.socket.emit('call-user', { to: w.bothInB.id, convId: b.groupId, type: 'video' });
    const [ring] = await bothB.waitFor('incoming-call') as [{ from: string; convId: string }];
    assert.equal(ring.from, w.B.admin.id);
    await settle();
    assert.deepEqual(bothA.received('incoming-call'), [], 'socket đang mở A của họ cũng đổ chuông cuộc gọi của B');

    // socket đang mở A không "bắt máy" hộ được cuộc gọi của B
    bothA.socket.emit('call-accepted', { to: w.B.admin.id, convId: b.groupId });
    bothA.socket.emit('call-declined', { to: w.B.admin.id });
    await settle();
    assert.deepEqual(bAdmin.received('call-accepted'), []);
    assert.deepEqual(bAdmin.received('call-declined'), []);
    // ...và câu trả lời nó nhận được không cho biết bên B có cuộc gọi đang đổ chuông hay không:
    // giống hệt khi "bắt máy" một người không hề gọi (cùng lặp lại id nó gửi lên, cùng lý do).
    bothA.socket.emit('call-accepted', { to: w.B.member.id, convId: b.groupId });
    await settle();
    assert.deepEqual(bothA.received('call-ended').filter(([e]) => (e as { reason: string }).reason === 'expired'), [
      [{ from: w.B.admin.id, reason: 'expired' }],
      [{ from: w.B.member.id, reason: 'expired' }],
    ]);
    bothB.socket.emit('call-accepted', { to: w.B.admin.id, convId: b.groupId });
    await bAdmin.waitFor('call-accepted');
    assertANeverSawB('cuộc gọi của B');
  });

  test('tín hiệu WebRTC và phòng gọi không đi xuyên gia đình', async () => {
    for (const s of aSide) {
      s.socket.emit('join-call-room', b.groupId);
      s.socket.emit('webrtc-offer', { to: w.B.member.id, offer: { sdp: 'gia' }, convId: b.groupId });
      s.socket.emit('webrtc-ice-candidate', { to: w.B.admin.id, candidate: { c: 1 }, convId: b.groupId });
      s.socket.emit('call-ended', { to: w.B.member.id, convId: b.groupId });
    }
    bAdmin.socket.emit('join-call-room', b.groupId);
    bothB.socket.emit('join-call-room', b.groupId);
    await bAdmin.waitFor('user-joined-call');
    await settle();
    for (const s of aSide) assert.deepEqual(s.received('room-users'), [], 'socket phía A vào được phòng gọi của B');
    for (const event of ['webrtc-offer', 'webrtc-ice-candidate', 'call-ended']) {
      assert.deepEqual(bMember.received(event), []);
    }
    assert.deepEqual(bAdmin.received('webrtc-ice-candidate'), []);
    // hai người đang chung cuộc gọi của B thì chuyển tín hiệu cho nhau được
    bothB.socket.emit('webrtc-offer', { to: w.B.admin.id, offer: { sdp: 'that' }, convId: b.groupId });
    await bAdmin.waitFor('webrtc-offer');
  });

  test('thông báo, yêu cầu quan hệ, cập nhật cây của B chỉ đẩy tới socket đang mở B', async () => {
    await expectStatus(server, 201, 'POST', '/api/family/requests', {
      as: w.B.other, body: { to_user_id: w.B.member.id, relation_type: 'anh họ', message: `xin chào ${B_MARK}` },
    });
    await bMember.waitFor('relation-request');
    await expectStatus(server, 201, 'POST', '/api/family/requests', {
      as: w.B.other, body: { to_user_id: w.bothInB.id, relation_type: 'chú' },
    });
    await bothB.waitFor('relation-request');
    // admin B ghi thẳng một quan hệ → cả gia đình B được báo tải lại cây
    await expectStatus(server, 201, 'POST', '/api/family/relationships', {
      as: w.B.admin, body: { user_id: w.B.admin.id, related_user_id: w.B.other.id, relation_type: 'em' },
    });
    await bMember.waitFor('family:updated');
    await bothB.waitFor('family:updated');
    // người nhận chấp nhận → người gửi nhận thông báo đẩy
    const bOther = await open(w.B.other);
    const pending = await expectStatus(server, 200, 'GET', '/api/family/requests', { as: w.B.member });
    await expectStatus(server, 200, 'PUT', `/api/family/requests/${pending.body.received[0].id}/accept`, { as: w.B.member });
    const [note] = await bOther.waitFor('notification') as [{ family_id: string }];
    assert.equal(note.family_id, w.B.family.id);
    await settle();
    for (const s of [...aSide, outsider]) {
      for (const event of ['relation-request', 'family:updated', 'notification']) {
        assert.deepEqual(s.received(event), [], `socket phía A nhận "${event}" của B`);
      }
    }
    assertANeverSawB('thông báo của B');
  });

  test('trạng thái trực tuyến chỉ lộ trong gia đình đang mở', async () => {
    const aIds = new Set(peopleOf(w.A));
    const bIds = new Set(peopleOf(w.B));
    const bSide = [bMember, bAdmin, bothB];
    const sawOnline = (s: TestSocket) => [...s.received('online-users').flat(2), ...s.received('user-online').flat()] as string[];

    // Người của B nối vào: thấy người của B (kể cả người ở cả hai nhà đang mở B), không thấy ai của A
    const lateB = await open(w.B.other);
    const [inB] = await lateB.waitFor('online-users') as [string[]];
    for (const id of [w.B.admin.id, w.B.member.id, w.B.other.id, w.bothInB.id]) {
      assert.ok(inB.includes(id), `người của B không thấy ${id} trực tuyến`);
    }
    assert.deepEqual(inB.filter(id => aIds.has(id) || id === w.outsider.id), [], 'người của B thấy người ngoài B trực tuyến');

    // Người của A nối vào: A được báo, B và người chưa có gia đình thì không
    const lateA = await open(w.A.other);
    await settle();
    assert.ok(aMember.received('user-online').flat().includes(w.A.other.id), 'gia đình A không được báo người của mình vào');
    for (const s of [...bSide, outsider]) assert.deepEqual(sawOnline(s).filter(id => aIds.has(id)), [], 'socket ngoài A thấy người của A trực tuyến');
    for (const s of aSide) assert.deepEqual(sawOnline(s).filter(id => bIds.has(id)), [], 'socket phía A thấy người của B trực tuyến');
    assert.deepEqual(outsider.received('online-users'), [[[]]], 'người chưa có gia đình phải thấy danh sách trống');

    lateA.close();
    lateB.close();
    await settle();
    assert.ok(aMember.received('user-offline').flat().includes(w.A.other.id), 'gia đình A không được báo người của mình rời');
    for (const s of [...bSide, outsider]) assert.deepEqual(s.received('user-offline').flat().filter(id => aIds.has(id as string)), []);
    for (const s of aSide) assert.deepEqual(s.received('user-offline').flat().filter(id => bIds.has(id as string)), []);
  });

  test('bị gỡ khỏi gia đình: socket bị ngắt, nối lại cũng không nghe, không gửi được vào hội thoại cũ', async () => {
    const disconnected = new Promise<void>(resolve => bothA.socket.once('disconnect', () => resolve()));
    await expectStatus(server, 200, 'DELETE', `/api/users/${w.bothInA.id}/membership`, { as: w.A.admin });
    await Promise.race([
      disconnected,
      settle(3000).then(() => { throw new Error('socket của người bị gỡ không bị ngắt'); }),
    ]);

    const again = await open(w.bothInA); // token cũ (mở A) vẫn hợp lệ để bắt tay, nhưng không còn là thành viên
    again.socket.emit('join-conversation', a.groupId);
    await settle();
    assert.deepEqual(again.received('online-users'), [[[]]], 'người đã bị gỡ vẫn thấy ai đang trực tuyến ở gia đình cũ');
    assert.deepEqual(aMember.received('user-online').flat().filter(id => id === w.bothInA.id).length <= 1, true,
      'người đã bị gỡ nối lại vẫn được báo là trực tuyến cho gia đình cũ');
    const ack = await send(again, a.groupId, 'vẫn còn đây');
    assert.equal(ack.ok, false);
    const fromAdmin = await send(aAdmin, a.groupId, `Tin sau khi gỡ ${A_MARK}`);
    assert.equal(fromAdmin.ok, true);
    await aMember.waitFor('new-message');
    await settle();
    assert.deepEqual(again.received('new-message'), [], 'người đã bị gỡ vẫn nhận tin nhắn của gia đình cũ');
    again.socket.emit('call-user', { to: w.A.member.id, convId: a.groupId, type: 'audio' });
    await settle();
    assert.deepEqual(aMember.received('incoming-call'), []);

    await expectStatus(server, 403, 'GET', `/api/conversations/${a.groupId}/messages`, { as: w.bothInA });
    await expectStatus(server, 403, 'GET', `/api/conversations/${a.groupId}/messages`, { as: w.bothInB });
    // chat riêng với người đã rời: người ở lại được báo rõ là tin không tới ai, không lưu tin
    const direct = await expectStatus(server, 201, 'POST', '/api/conversations', { as: w.A.member, body: { memberIds: [w.A.other.id] } });
    await expectStatus(server, 201, 'POST', `/api/conversations/${direct.body.id}/messages`, { as: w.A.member, body: { content: 'còn đó không' } });
    await expectStatus(server, 200, 'DELETE', `/api/users/${w.A.other.id}/membership`, { as: w.A.admin });
    const gone = await expectStatus(server, 409, 'POST', `/api/conversations/${direct.body.id}/messages`, { as: w.A.member, body: { content: 'alo' } });
    assert.match(gone.body.error, /không còn ở trong gia đình/);
    aMember.socket.emit('join-conversation', direct.body.id);
    const viaSocket = await send(aMember, direct.body.id, 'alo');
    assert.deepEqual(viaSocket, { ok: false, error: gone.body.error });
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', direct.body.id).n, 1);
    const list = await expectStatus(server, 200, 'GET', '/api/conversations', { as: w.A.member });
    const listed = list.body.find((c: { id: string }) => c.id === direct.body.id);
    assert.deepEqual(
      listed.members.map((m: { id: string; in_family: number }) => [m.id, m.in_family]).sort(),
      [[w.A.member.id, 1], [w.A.other.id, 0]].sort(),
    );
    // nhóm thì vẫn nhắn được dù có người đã rời
    assert.equal((await send(aMember, a.groupId, 'cả nhà ơi')).ok, true);

    // tin nhắn cũ của họ ở lại với gia đình
    const kept = one<{ n: number }>(
      'SELECT COUNT(*) AS n FROM conversation_members WHERE conversation_id = ? AND user_id = ?', a.groupId, w.bothInA.id);
    assert.equal(kept.n, 1);
  });
});

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import sharp from 'sharp';
import { startServer, call, settle, TestServer, Registered } from './helpers/harness';
import {
  buildWorld, expectStatus, assertNoLeak, expectFamilyUntouched, peopleOf, World, A_MARK, B_MARK,
} from './helpers/world';

// Cách ly giữa hai gia đình cho: bài viết, bình luận, cảm xúc, album, ảnh, sự kiện, file tải lên.

let server: TestServer;
let w: World;
let png: Buffer;

interface Stuff {
  postId: string;
  postImage: string;   // tên file ảnh của bài viết trong uploads/
  commentId: string;
  albumId: string;
  photoId: string;
  photoFile: string;
  eventId: string;
  personalEventId: string;
  avatarFile: string;  // ảnh đại diện của member
  chatFile: string;    // file tải qua POST /api/upload
}
let a: Stuff;
let b: Stuff;
let bSecrets: string[];

const one = <T>(sql: string, ...params: unknown[]): T => {
  const db = server.openDb();
  try { return db.prepare(sql).get(...params) as T; } finally { db.close(); }
};

function imageForm(field: string, count = 1): FormData {
  const form = new FormData();
  for (let i = 0; i < count; i++) form.append(field, new Blob([new Uint8Array(png)], { type: 'image/png' }), `anh-${i}.png`);
  return form;
}

const fileOf = (url: string): string => {
  assert.match(url, /^\/uploads\/[A-Za-z0-9._-]+$/, `ảnh không lưu trên đĩa: ${url}`);
  return url.slice('/uploads/'.length);
};

async function makeStuff(side: World['A'], mark: string): Promise<Stuff> {
  const form = imageForm('media');
  form.append('content', `Bài viết ${mark}`);
  const post = await expectStatus(server, 201, 'POST', '/api/posts', { as: side.admin, form });
  const comment = await expectStatus(server, 201, 'POST', `/api/posts/${post.body.id}/comments`, {
    as: side.member, body: { content: `Bình luận ${mark}` },
  });
  await expectStatus(server, 200, 'POST', `/api/posts/${post.body.id}/reactions`, { as: side.member, body: { type: 'love' } });
  const album = await expectStatus(server, 201, 'POST', '/api/albums', {
    as: side.admin, body: { title: `Album ${mark}`, description: `mô tả ${mark}` },
  });
  const photos = await expectStatus(server, 201, 'POST', `/api/albums/${album.body.id}/photos`, {
    as: side.admin, form: imageForm('photos'),
  });
  const event = await expectStatus(server, 201, 'POST', '/api/events', {
    as: side.admin, body: { title: `Họp mặt ${mark}`, date: '2099-01-01', description: `ghi chú ${mark}` },
  });
  const personal = await expectStatus(server, 201, 'POST', '/api/events', {
    as: side.member, body: { title: `Sinh nhật ${mark}`, date: '2099-02-02', type: 'birthday', user_id: side.member.id },
  });
  const avatar = await expectStatus(server, 200, 'POST', `/api/users/${side.member.id}/avatar`, {
    as: side.member, form: imageForm('avatar'),
  });
  const chat = await expectStatus(server, 200, 'POST', '/api/upload', { as: side.member, form: imageForm('file') });
  return {
    postId: post.body.id,
    postImage: fileOf(JSON.parse(post.body.media)[0]),
    commentId: comment.body.id,
    albumId: album.body.id,
    photoId: photos.body[0].id,
    photoFile: fileOf(photos.body[0].url),
    eventId: event.body.id,
    personalEventId: personal.body.id,
    avatarFile: fileOf(avatar.body.url),
    chatFile: chat.body.filename,
  };
}

before(async () => {
  png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#cc3344' } }).png().toBuffer();
  server = await startServer();
  w = await buildWorld(server);
  a = await makeStuff(w.A, A_MARK);
  b = await makeStuff(w.B, B_MARK);
  bSecrets = [
    B_MARK, w.B.family.id, ...peopleOf(w.B), b.postId, b.postImage, b.commentId, b.albumId, b.photoId,
    b.photoFile, b.eventId, b.personalEventId, b.avatarFile, b.chatFile,
  ];
});
after(async () => { await server?.stop(); });

describe('người của A đọc nội dung', () => {
  test('bảng tin, album, sự kiện chỉ có nội dung của A', async () => {
    const lists = [
      '/api/posts', '/api/posts?limit=100&offset=0', '/api/posts?limit=-1', '/api/albums', '/api/events',
      '/api/events?upcoming=true', `/api/events?userId=${w.B.member.id}`,
    ];
    for (const actor of [w.A.admin, w.A.member, w.bothInA]) {
      for (const route of lists) {
        const res = await expectStatus(server, 200, 'GET', route, { as: actor });
        assertNoLeak(res, bSecrets, `${actor.name} GET ${route}`);
      }
    }
    const feed = await expectStatus(server, 200, 'GET', '/api/posts', { as: w.A.member });
    assert.deepEqual(feed.body.map((p: { id: string }) => p.id), [a.postId]);
    assert.equal(feed.body[0].comment_count, 1);
    assert.equal(feed.body[0].my_reaction, 'love');
    const events = await expectStatus(server, 200, 'GET', '/api/events', { as: w.A.member });
    assert.deepEqual(events.body.map((e: { id: string }) => e.id).sort(), [a.eventId, a.personalEventId].sort());
  });

  test('bình luận và ảnh của B theo id trả 404', async () => {
    for (const actor of [w.A.admin, w.A.member, w.bothInA]) {
      const comments = await expectStatus(server, 404, 'GET', `/api/posts/${b.postId}/comments`, { as: actor });
      assertNoLeak(comments, bSecrets, 'bình luận của B');
      const photos = await expectStatus(server, 404, 'GET', `/api/albums/${b.albumId}/photos`, { as: actor });
      assertNoLeak(photos, bSecrets, 'ảnh của B');
    }
  });

  test('trang cá nhân của người ở cả hai nhà chỉ hiện bài họ đăng trong gia đình đang mở', async () => {
    const inB = await expectStatus(server, 201, 'POST', '/api/posts', { as: w.bothInB, body: { content: `Tâm sự ${B_MARK}` } });
    const inA = await expectStatus(server, 201, 'POST', '/api/posts', { as: w.bothInA, body: { content: `Tâm sự ${A_MARK}` } });
    const profile = await expectStatus(server, 200, 'GET', `/api/users/${w.bothInA.id}`, { as: w.A.admin });
    assertNoLeak(profile, [B_MARK, inB.body.id], 'trang cá nhân xem từ A');
    assert.deepEqual(profile.body.posts.map((p: { id: string }) => p.id), [inA.body.id]);
    const feedA = await expectStatus(server, 200, 'GET', '/api/posts', { as: w.bothInA });
    assertNoLeak(feedA, [B_MARK, inB.body.id], 'bảng tin A của người ở cả hai nhà');
  });
});

describe('người của A ghi vào nội dung của B', () => {
  test('không bình luận, thả cảm xúc, xoá được bài của B', async () => {
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      for (const actor of [w.A.admin, w.A.member, w.bothInA]) {
        await expectStatus(server, 404, 'POST', `/api/posts/${b.postId}/comments`, { as: actor, body: { content: 'chen vào' } });
        await expectStatus(server, 404, 'POST', `/api/posts/${b.postId}/reactions`, { as: actor, body: { type: 'like' } });
        await expectStatus(server, 404, 'DELETE', `/api/posts/${b.postId}`, { as: actor });
      }
    });
  });

  test('không thêm, xoá được ảnh hay album của B; file tải lên kèm yêu cầu bị từ chối không nằm lại trên đĩa', async () => {
    const filesBefore = fs.readdirSync(server.uploadDir).sort();
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectFamilyUntouched(server, w.A.family.id, async () => {
        for (const actor of [w.A.admin, w.bothInA]) {
          await expectStatus(server, 404, 'POST', `/api/albums/${b.albumId}/photos`, { as: actor, form: imageForm('photos', 2) });
          await expectStatus(server, 404, 'DELETE', `/api/albums/${b.albumId}/photos/${b.photoId}`, { as: actor });
          // ảnh của B gọi qua album của A cũng không xoá được
          await expectStatus(server, 404, 'DELETE', `/api/albums/${a.albumId}/photos/${b.photoId}`, { as: actor });
          await expectStatus(server, 404, 'DELETE', `/api/albums/${b.albumId}`, { as: actor });
        }
      });
    });
    await settle(300); // file tạm được xoá không đồng bộ
    assert.deepEqual(fs.readdirSync(server.uploadDir).sort(), filesBefore);
  });

  test('sự kiện: không gắn người B, không sửa, không xoá sự kiện của B', async () => {
    await expectFamilyUntouched(server, w.B.family.id, async () => {
      await expectFamilyUntouched(server, w.A.family.id, async () => {
        for (const actor of [w.A.admin, w.bothInA]) {
          await expectStatus(server, 404, 'POST', '/api/events', {
            as: actor, body: { title: 'sự kiện lạc', date: '2099-03-03', user_id: w.B.member.id },
          });
          await expectStatus(server, 404, 'PUT', `/api/events/${b.eventId}`, { as: actor, body: { title: 'bị sửa' } });
          await expectStatus(server, 404, 'DELETE', `/api/events/${b.eventId}`, { as: actor });
        }
        await expectStatus(server, 404, 'PUT', `/api/events/${a.eventId}`, { as: w.A.admin, body: { user_id: w.B.member.id } });
      });
    });
  });
});

describe('file tải lên thuộc về gia đình', () => {
  const owner = (filename: string) => one<{ family_id: string | null; owner_user_id: string | null } | undefined>(
    'SELECT family_id, owner_user_id FROM uploads WHERE filename = ?', filename);

  test('mỗi file lưu trên đĩa được ghi nhận cho đúng gia đình / đúng người', () => {
    for (const [side, stuff] of [[w.A, a], [w.B, b]] as const) {
      for (const file of [stuff.postImage, stuff.photoFile, stuff.chatFile]) {
        assert.deepEqual({ ...owner(file) }, { family_id: side.family.id, owner_user_id: null }, file);
        assert.ok(fs.existsSync(`${server.uploadDir}/${file}`), `thiếu file ${file}`);
      }
      assert.deepEqual({ ...owner(stuff.avatarFile) }, { family_id: null, owner_user_id: side.member.id });
    }
  });

  const fetchFile = (file: string, as: Registered) => call(server, 'GET', `/uploads/${file}?t=${as.token}`);

  // Route GET /uploads/:filename nằm trong index.ts, file đang bị nhánh sao lưu giữ: handler mới
  // (routes/files.ts) đã viết nhưng chưa được gắn. Bỏ `todo` khi đã gắn.
  test('GET /uploads: người của A không tải được file của B', { todo: 'chờ gắn serveUpload vào index.ts' }, async () => {
    for (const actor of [w.A.admin, w.A.member, w.bothInA, w.outsider]) {
      for (const file of [b.postImage, b.photoFile, b.chatFile, b.avatarFile]) {
        assert.equal((await fetchFile(file, actor)).status, 404, `${actor.name} tải được ${file} của B`);
      }
    }
    for (const file of [b.postImage, b.photoFile, b.chatFile, b.avatarFile]) {
      assert.equal((await fetchFile(file, w.B.other)).status, 200);
      assert.equal((await fetchFile(file, w.bothInB)).status, 200);
    }
    assert.equal((await fetchFile('khong-co-file-nay.webp', w.B.admin)).status, 404);
  });
});

describe('ảnh hỏng', () => {
  const badForm = (field: string, withGood: boolean): FormData => {
    const form = new FormData();
    if (withGood) form.append(field, new Blob([new Uint8Array(png)], { type: 'image/png' }), 'tot.png');
    form.append(field, new Blob([new TextEncoder().encode('đây không phải ảnh')], { type: 'image/png' }), 'hong.png');
    return form;
  };

  test('bị từ chối bằng 400 dễ hiểu, không lưu gì và không để lại file nào trên đĩa', async () => {
    const filesBefore = fs.readdirSync(server.uploadDir).sort();
    await expectFamilyUntouched(server, w.A.family.id, async () => {
      const lone = badForm('media', false);
      lone.append('content', 'bài kèm ảnh hỏng');
      const post = await expectStatus(server, 400, 'POST', '/api/posts', { as: w.A.member, form: lone });
      assert.match(post.body.error, /không đọc được/);
      // một ảnh tốt đi cùng một ảnh hỏng: cả lô bị bỏ
      const mixed = badForm('media', true);
      mixed.append('content', 'bài kèm một ảnh tốt một ảnh hỏng');
      await expectStatus(server, 400, 'POST', '/api/posts', { as: w.A.member, form: mixed });
      await expectStatus(server, 400, 'POST', `/api/albums/${a.albumId}/photos`, { as: w.A.admin, form: badForm('photos', true) });
      const avatar = await expectStatus(server, 400, 'POST', `/api/users/${w.A.other.id}/avatar`, { as: w.A.other, form: badForm('avatar', false) });
      assert.match(avatar.body.error, /không đọc được/);
    });
    await settle(300);
    assert.deepEqual(fs.readdirSync(server.uploadDir).sort(), filesBefore);
  });

  test('ảnh thật bị cắt cụt (tải dở) cũng là 400 chứ không phải lỗi máy chủ', async () => {
    // Phần đầu file còn đúng nên qua được bước nhận dạng; chỉ hỏng khi giải mã
    const noise = { raw: { width: 200, height: 200, channels: 3 as const } };
    const pixels = Buffer.from(Array.from({ length: 200 * 200 * 3 }, (_, i) => (i * 7919) % 251));
    const whole = {
      png: await sharp(pixels, noise).png().toBuffer(),
      jpeg: await sharp(pixels, noise).jpeg().toBuffer(),
      webp: await sharp(pixels, noise).webp().toBuffer(),
    };
    const filesBefore = fs.readdirSync(server.uploadDir).sort();
    for (const [kind, bytes] of Object.entries(whole)) {
      const form = new FormData();
      const half = new Uint8Array(bytes.subarray(0, Math.floor(bytes.length / 2)));
      form.append('media', new Blob([half], { type: `image/${kind}` }), `cut.${kind}`);
      form.append('content', 'bài kèm ảnh tải dở');
      const res = await expectStatus(server, 400, 'POST', '/api/posts', { as: w.A.member, form });
      assert.match(res.body.error, /không đọc được/, `ảnh ${kind} cắt cụt`);
    }
    await settle(300);
    assert.deepEqual(fs.readdirSync(server.uploadDir).sort(), filesBefore);
  });
});

describe('trong một gia đình', () => {
  test('thành viên bình luận, thả cảm xúc; chỉ tác giả hoặc admin gia đình xoá được bài', async () => {
    const post = await expectStatus(server, 201, 'POST', '/api/posts', { as: w.A.member, body: { content: `Bài của con ${A_MARK}` } });
    await expectStatus(server, 201, 'POST', `/api/posts/${post.body.id}/comments`, { as: w.A.other, body: { content: 'hay quá' } });
    assert.equal((await expectStatus(server, 200, 'POST', `/api/posts/${post.body.id}/reactions`, { as: w.A.other, body: { type: 'like' } })).body.action, 'added');
    assert.equal((await expectStatus(server, 200, 'POST', `/api/posts/${post.body.id}/reactions`, { as: w.A.other, body: { type: 'love' } })).body.action, 'updated');
    assert.equal((await expectStatus(server, 200, 'POST', `/api/posts/${post.body.id}/reactions`, { as: w.A.other, body: { type: 'love' } })).body.action, 'removed');
    await expectStatus(server, 403, 'DELETE', `/api/posts/${post.body.id}`, { as: w.A.other });
    await expectStatus(server, 200, 'DELETE', `/api/posts/${post.body.id}`, { as: w.A.admin });
    await expectStatus(server, 404, 'GET', `/api/posts/${post.body.id}/comments`, { as: w.A.member });
  });

  test('album và sự kiện: người tạo hoặc admin gia đình sửa / xoá; người khác thì không', async () => {
    await expectStatus(server, 403, 'POST', `/api/albums/${a.albumId}/photos`, { as: w.A.member, form: imageForm('photos') });
    await expectStatus(server, 403, 'DELETE', `/api/albums/${a.albumId}`, { as: w.A.member });
    await expectStatus(server, 403, 'PUT', `/api/events/${a.eventId}`, { as: w.A.member, body: { title: 'sửa trộm' } });
    const edited = await expectStatus(server, 200, 'PUT', `/api/events/${a.personalEventId}`, {
      as: w.A.admin, body: { title: `Sinh nhật (admin sửa) ${A_MARK}`, user_id: w.A.member.id },
    });
    assert.equal(edited.body.user_id, w.A.member.id);
    await expectStatus(server, 200, 'DELETE', `/api/events/${a.personalEventId}`, { as: w.A.member });
    const photos = await expectStatus(server, 200, 'GET', `/api/albums/${a.albumId}/photos`, { as: w.A.other });
    assert.deepEqual(photos.body.map((p: { id: string }) => p.id), [a.photoId]);
  });

  test('người rời gia đình để lại bài viết của mình cho gia đình đó', async () => {
    const post = one<{ id: string }>('SELECT id FROM posts WHERE family_id = ? AND author_id = ?', w.A.family.id, w.bothInA.id);
    await expectStatus(server, 200, 'DELETE', `/api/users/${w.bothInA.id}/membership`, { as: w.A.admin });
    const feed = await expectStatus(server, 200, 'GET', '/api/posts', { as: w.A.member });
    assert.ok(feed.body.some((p: { id: string }) => p.id === post.id));
    // họ không còn đọc, không còn bình luận được ở đó
    await expectStatus(server, 403, 'GET', '/api/posts', { as: w.bothInA });
    await expectStatus(server, 403, 'POST', `/api/posts/${post.id}/comments`, { as: w.bothInA, body: { content: 'vẫn còn đây' } });
  });
});

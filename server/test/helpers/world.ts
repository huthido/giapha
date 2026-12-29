import assert from 'node:assert/strict';
import {
  call, register, createFamily, switchFamily, joinByInvite,
  TestServer, Registered, TestFamily, ApiResult,
} from './harness';

/**
 * Hai gia đình A và B dùng chung cho các phép thử cách ly.
 *
 * Mọi chữ thuộc về B (tên người, tên nhánh, nội dung…) mang dấu `B_MARK`, mọi chữ của A mang
 * `A_MARK`: phản hồi nào trả cho người của A mà chứa `B_MARK` hoặc một id của B là lọt dữ liệu.
 */
export const A_MARK = 'AAA-dau-rieng-cua-A';
export const B_MARK = 'BBB-dau-rieng-cua-B';

export interface Side {
  family: TestFamily;
  /** Người lập gia đình: admin của gia đình đó. */
  admin: Registered;
  /** Thành viên thường, vào bằng lời mời của admin (là "con" của admin). */
  member: Registered;
  /** Thành viên thường thứ hai, vào bằng lời mời không kèm quan hệ. */
  other: Registered;
}

export interface World {
  A: Side;
  B: Side;
  /** Một người ở CẢ hai gia đình (thành viên thường ở cả hai): cùng tài khoản, hai token. */
  bothInA: Registered;
  bothInB: Registered;
  /** Người đã đăng ký nhưng chưa thuộc gia đình nào. */
  outsider: Registered;
}

async function buildSide(server: TestServer, mark: string, label: string): Promise<Side> {
  const founder = await register(server, `Trưởng ${label} ${mark}`);
  const { family, founder: admin } = await createFamily(server, founder, `Gia đình ${label} ${mark}`);
  const member = await joinByInvite(server, admin, await register(server, `Con ${label} ${mark}`), 'con');
  const other = await joinByInvite(server, admin, await register(server, `Họ hàng ${label} ${mark}`));
  return { family, admin, member, other };
}

export async function buildWorld(server: TestServer): Promise<World> {
  const A = await buildSide(server, A_MARK, 'A');
  const B = await buildSide(server, B_MARK, 'B');
  // Người ở cả hai gia đình: tên không mang dấu của bên nào (họ là người của cả hai)
  const both = await register(server, 'Người Ở Cả Hai Nhà');
  const inA = await joinByInvite(server, A.admin, both);
  const inB = await joinByInvite(server, B.admin, inA);
  const outsider = await register(server, 'Người Chưa Có Gia Đình');
  return {
    A, B,
    bothInA: await switchFamily(server, inB, A.family.id),
    bothInB: await switchFamily(server, inB, B.family.id),
    outsider,
  };
}

/** Gọi API và đòi đúng mã trạng thái; trả về phản hồi. Lỗi kèm nguyên văn phản hồi. */
export async function expectStatus(
  server: TestServer, expected: number | number[], method: string, route: string,
  opts: Parameters<typeof call>[3] = {},
): Promise<ApiResult> {
  const res = await call(server, method, route, opts);
  const allowed = Array.isArray(expected) ? expected : [expected];
  assert.ok(allowed.includes(res.status), `${method} ${route} trả ${res.status}, chờ ${allowed.join(' / ')}: ${res.text.slice(0, 300)}`);
  return res;
}

/**
 * Phản hồi không được chứa bất kỳ chuỗi nào trong `forbidden` (dấu riêng hoặc id của gia đình
 * kia). So trên NGUYÊN VĂN phản hồi, nên bắt được cả dữ liệu lọt ở trường lồng sâu.
 */
export function assertNoLeak(res: ApiResult, forbidden: readonly string[], what: string): void {
  for (const needle of forbidden) {
    assert.equal(
      res.text.includes(needle), false,
      `${what}: phản hồi chứa "${needle}" của gia đình khác: ${res.text.slice(0, 400)}`,
    );
  }
}

/** Các id người của một bên (dùng làm chuỗi cấm khi dò rò rỉ). */
export const peopleOf = (side: Side): string[] => [side.admin.id, side.member.id, side.other.id];

/**
 * Ảnh chụp mọi dòng thuộc một gia đình trong DB (và hồ sơ của các thành viên chỉ ở gia đình đó),
 * dưới dạng chuỗi JSON ổn định. So ảnh chụp trước và sau một loạt lần ghi bị từ chối để chứng minh
 * dữ liệu của gia đình đó KHÔNG đổi, thay vì chỉ tin vào mã trạng thái.
 */
export function snapshotFamily(server: TestServer, familyId: string): string {
  const db = server.openDb();
  try {
    const scoped = [
      'families:id', 'family_members', 'family_nodes', 'relationships', 'relationship_requests', 'branches',
      'tree_shares', 'invite_tokens', 'posts', 'albums', 'events', 'conversations', 'notifications', 'uploads',
    ];
    const out: Record<string, unknown[]> = {};
    for (const entry of scoped) {
      const [table, column = 'family_id'] = entry.split(':');
      out[table] = db.prepare(`SELECT * FROM ${table} WHERE ${column} = ? ORDER BY 1, 2`).all(familyId);
    }
    const child = (table: string, parent: string, fk: string): void => {
      out[table] = db.prepare(
        `SELECT c.* FROM ${table} c JOIN ${parent} p ON p.id = c.${fk} WHERE p.family_id = ? ORDER BY 1, 2`
      ).all(familyId);
    };
    child('comments', 'posts', 'post_id');
    child('reactions', 'posts', 'post_id');
    child('photos', 'albums', 'album_id');
    child('conversation_members', 'conversations', 'conversation_id');
    child('messages', 'conversations', 'conversation_id');
    // Hồ sơ của các thành viên: sửa hồ sơ / đặt lại mật khẩu / xoá tài khoản đều lộ ra ở đây
    out.users = db.prepare(
      `SELECT u.* FROM users u JOIN family_members m ON m.user_id = u.id WHERE m.family_id = ? ORDER BY u.id`
    ).all(familyId);
    return JSON.stringify(out);
  } finally {
    db.close();
  }
}

/** Chạy `attempts`, rồi khẳng định dữ liệu của gia đình `familyId` y nguyên như trước đó. */
export async function expectFamilyUntouched(
  server: TestServer, familyId: string, attempts: () => Promise<void>,
): Promise<void> {
  const before = snapshotFamily(server, familyId);
  await attempts();
  assert.equal(snapshotFamily(server, familyId), before, `dữ liệu của gia đình ${familyId} đã bị thay đổi`);
}

import db from '../db/database';

/**
 * Tra cứu tài nguyên THEO GIA ĐÌNH. Mọi lần route lấy một thứ theo id do client gửi (người, bài
 * viết, album, hội thoại…) phải đi qua các hàm ở đây: hàm nào cũng đòi `familyId` và chỉ trả về
 * khi tài nguyên thuộc đúng gia đình đó. Tài nguyên của gia đình khác trả `undefined` y như không
 * tồn tại, nên route trả 404 và không lộ ra là id ấy có thật.
 */

/** Người này có là thành viên của gia đình không. */
export function memberInFamily(familyId: string, userId: unknown): userId is string {
  if (typeof userId !== 'string' || !userId) return false;
  return !!db.prepare('SELECT 1 FROM family_members WHERE family_id = ? AND user_id = ?').get(familyId, userId);
}

/** Mọi id trong danh sách đều là thành viên của gia đình (danh sách rỗng → true). */
export function allMembersInFamily(familyId: string, userIds: readonly string[]): boolean {
  return userIds.every(id => memberInFamily(familyId, id));
}

/** Số gia đình mà tài khoản này đang là thành viên. */
export function familyCountOf(userId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM family_members WHERE user_id = ?').get(userId) as { n: number }).n;
}

/**
 * Tài khoản CHỈ thuộc gia đình này. Admin gia đình chỉ được đặt lại mật khẩu / sửa hồ sơ hộ / xoá
 * những tài khoản như vậy: với tài khoản còn ở gia đình khác, các thao tác đó sẽ với sang gia đình
 * kia (đặt lại mật khẩu là vào được mọi gia đình của người đó).
 */
export function soleFamilyAccount(familyId: string, userId: string): boolean {
  return memberInFamily(familyId, userId) && familyCountOf(userId) === 1;
}

/** Số admin của gia đình. */
export function familyAdminCount(familyId: string): number {
  return (db.prepare(
    `SELECT COUNT(*) AS n FROM family_members WHERE family_id = ? AND role = 'admin'`
  ).get(familyId) as { n: number }).n;
}

/**
 * Tài khoản này có để lại nội dung ở một gia đình KHÁC không (bài viết, bình luận, cảm xúc, album,
 * ảnh, sự kiện, hội thoại, tin nhắn, cuộc gọi, nhánh). Xoá hẳn tài khoản sẽ xoá dây chuyền cả những thứ đó,
 * nên admin của gia đình này không được xoá: chỉ gỡ khỏi gia đình.
 */
export function hasContentInOtherFamily(familyId: string, userId: string): boolean {
  const checks = [
    'SELECT 1 FROM posts WHERE author_id = @u AND family_id != @f',
    'SELECT 1 FROM comments c JOIN posts p ON p.id = c.post_id WHERE c.author_id = @u AND p.family_id != @f',
    'SELECT 1 FROM reactions r JOIN posts p ON p.id = r.post_id WHERE r.user_id = @u AND p.family_id != @f',
    'SELECT 1 FROM albums WHERE owner_id = @u AND family_id != @f',
    'SELECT 1 FROM photos ph JOIN albums a ON a.id = ph.album_id WHERE ph.uploader_id = @u AND a.family_id != @f',
    'SELECT 1 FROM events WHERE (created_by = @u OR user_id = @u) AND family_id != @f',
    'SELECT 1 FROM conversations WHERE created_by = @u AND family_id != @f',
    'SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.sender_id = @u AND c.family_id != @f',
    'SELECT 1 FROM branches WHERE (created_by = @u OR root_user_id = @u) AND family_id != @f',
    'SELECT 1 FROM calls k JOIN conversations c ON c.id = k.conversation_id WHERE k.caller_id = @u AND c.family_id != @f',
  ];
  return checks.some(sql => !!db.prepare(`${sql} LIMIT 1`).get({ u: userId, f: familyId }));
}

type Row = Record<string, unknown>;

function byIdInFamily<T extends Row>(table: string, familyId: string, id: unknown): T | undefined {
  if (typeof id !== 'string' || !id) return undefined;
  return db.prepare(`SELECT * FROM ${table} WHERE id = ? AND family_id = ?`).get(id, familyId) as T | undefined;
}

export interface PostRow extends Row { id: string; family_id: string; author_id: string }
export interface AlbumRow extends Row { id: string; family_id: string; owner_id: string }
export interface EventRow extends Row { id: string; family_id: string; created_by: string; user_id: string | null; type: string }
export interface BranchRow extends Row { id: string; family_id: string; created_by: string; root_user_id: string }
export interface NodeRow extends Row { id: string; family_id: string; user_id: string }
export interface ConversationRow extends Row { id: string; family_id: string; created_by: string; type: string }

export const postInFamily = (familyId: string, id: unknown) => byIdInFamily<PostRow>('posts', familyId, id);
export const albumInFamily = (familyId: string, id: unknown) => byIdInFamily<AlbumRow>('albums', familyId, id);
export const eventInFamily = (familyId: string, id: unknown) => byIdInFamily<EventRow>('events', familyId, id);
export const branchInFamily = (familyId: string, id: unknown) => byIdInFamily<BranchRow>('branches', familyId, id);
export const nodeInFamily = (familyId: string, id: unknown) => byIdInFamily<NodeRow>('family_nodes', familyId, id);

/**
 * Hội thoại mà người này được vào: thuộc gia đình `familyId`, họ là thành viên của hội thoại VÀ
 * còn là thành viên của gia đình đó. Người đã rời / bị gỡ khỏi gia đình vẫn còn dòng trong
 * `conversation_members` (tin nhắn cũ của họ ở lại) nhưng không vào được hội thoại nữa.
 * Dùng cho cả REST lẫn socket, và để kiểm NGƯỜI KHÁC (vd. người được gọi).
 */
/**
 * Hội thoại RIÊNG mà người kia không còn nhận được gì: họ đã rời / bị gỡ khỏi gia đình, hoặc tài
 * khoản đã bị xoá. Tin gửi vào đó sẽ không ai đọc, nên nơi gửi phải từ chối và nói rõ.
 */
export function directPeerGone(conv: ConversationRow, userId: string): boolean {
  if (conv.type !== 'direct') return false;
  return !db.prepare(
    `SELECT 1 FROM conversation_members cm
     JOIN family_members fm ON fm.family_id = ? AND fm.user_id = cm.user_id
     WHERE cm.conversation_id = ? AND cm.user_id != ?`
  ).get(conv.family_id, conv.id, userId);
}

export const PEER_GONE_MESSAGE = 'Người này không còn ở trong gia đình nên không nhận được tin nhắn';

export function conversationFor(familyId: string, userId: string, id: unknown): ConversationRow | undefined {
  if (typeof id !== 'string' || !id || !userId) return undefined;
  return db.prepare(
    `SELECT c.* FROM conversations c
     JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ?
     JOIN family_members fm ON fm.family_id = c.family_id AND fm.user_id = cm.user_id
     WHERE c.id = ? AND c.family_id = ?`
  ).get(userId, id, familyId) as ConversationRow | undefined;
}

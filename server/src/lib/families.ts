import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { UserInputError } from './safe';
import { FAMILY_SCOPED_TABLES } from '../db/family-guards';
import { MANAGED_EMAIL_SUFFIX } from './relations';
import { garageKeyOf } from '../middleware/upload';

/**
 * Gia đình và tư cách thành viên. Mỗi tài khoản có thể ở nhiều gia đình; mọi dữ liệu (cây, bài
 * viết, ảnh, tin nhắn…) thuộc về đúng một gia đình. Quyền admin tính theo từng gia đình
 * (`family_members.role`); cột `users.role` cũ không còn được đọc.
 */

export type FamilyRole = 'admin' | 'member';

export interface FamilySummary { id: string; name: string; role: FamilyRole }

export const FAMILY_NAME_MAX = 80;

/** Vai trò của người này trong gia đình, hoặc null nếu không phải thành viên. */
export function roleInFamily(familyId: string, userId: string): FamilyRole | null {
  const row = db.prepare('SELECT role FROM family_members WHERE family_id = ? AND user_id = ?')
    .get(familyId, userId) as { role: FamilyRole } | undefined;
  return row?.role ?? null;
}

export function isFamilyMember(familyId: string, userId: string): boolean {
  return roleInFamily(familyId, userId) !== null;
}

/** Các gia đình người này đang là thành viên, gia đình vào trước đứng trước. */
export function familiesOf(userId: string): FamilySummary[] {
  return db.prepare(
    `SELECT f.id, f.name, m.role
     FROM family_members m JOIN families f ON f.id = m.family_id
     WHERE m.user_id = ?
     ORDER BY m.joined_at, f.id`
  ).all(userId) as FamilySummary[];
}

/**
 * Gia đình mở mặc định khi phiên không nêu gia đình nào (vừa đăng nhập, hoặc token cấp trước khi
 * có nhiều gia đình): gia đình mở gần nhất nếu còn là thành viên, không thì gia đình vào sớm nhất.
 */
export function defaultFamilyOf(userId: string): { familyId: string; role: FamilyRole } | null {
  const last = db.prepare(
    `SELECT m.family_id AS familyId, m.role
     FROM users u JOIN family_members m ON m.family_id = u.last_family_id AND m.user_id = u.id
     WHERE u.id = ?`
  ).get(userId) as { familyId: string; role: FamilyRole } | undefined;
  if (last) return last;
  const first = db.prepare(
    `SELECT family_id AS familyId, role FROM family_members WHERE user_id = ? ORDER BY joined_at, family_id LIMIT 1`
  ).get(userId) as { familyId: string; role: FamilyRole } | undefined;
  return first ?? null;
}

export function rememberFamily(userId: string, familyId: string): void {
  db.prepare('UPDATE users SET last_family_id = ? WHERE id = ?').run(familyId, userId);
}

export interface SessionFamilyFields {
  /** Gia đình đang mở của phiên; null khi chưa thuộc gia đình nào (hoặc vừa bị gỡ khỏi gia đình đó). */
  family_id: string | null;
  family_name: string | null;
  /** Vai trò ở gia đình đang mở. Giữ tên `role` vì client vẫn đọc trường này. */
  role: FamilyRole;
  families: FamilySummary[];
  is_server_admin: 0 | 1;
}

/** Phần "gia đình" đi kèm thông tin người dùng trong phản hồi đăng nhập / đăng ký / `me`. */
export function sessionFamilyFields(userId: string, familyId: string | null): SessionFamilyFields {
  const families = familiesOf(userId);
  const active = familyId ? families.find(f => f.id === familyId) : undefined;
  const flags = db.prepare('SELECT is_server_admin FROM users WHERE id = ?').get(userId) as
    { is_server_admin: number } | undefined;
  return {
    family_id: active?.id ?? null,
    family_name: active?.name ?? null,
    role: active?.role ?? 'member',
    families,
    is_server_admin: flags?.is_server_admin ? 1 : 0,
  };
}

/** Tên gia đình đã chuẩn hoá; ném UserInputError nếu không dùng được. */
export function cleanFamilyName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new UserInputError('Hãy đặt tên cho gia đình');
  if (name.length > FAMILY_NAME_MAX) throw new UserInputError(`Tên gia đình dài tối đa ${FAMILY_NAME_MAX} ký tự`);
  return name;
}

/**
 * Đưa một người vào gia đình và cho họ một node trên cây của gia đình đó. Gọi BÊN TRONG một
 * transaction của nơi gọi. Người đã là thành viên thì giữ nguyên vai trò hiện có.
 */
export function addFamilyMember(familyId: string, userId: string, role: FamilyRole = 'member'): void {
  db.prepare('INSERT OR IGNORE INTO family_members (family_id, user_id, role) VALUES (?, ?, ?)')
    .run(familyId, userId, role);
  // Người từng ở gia đình này (vd. bị tách lúc chuyển sang nhiều gia đình) còn node cũ: dùng lại
  db.prepare(
    `INSERT INTO family_nodes (id, family_id, user_id, generation, pos_x, pos_y)
     SELECT ?, ?, ?, 0, 400, 100
     WHERE NOT EXISTS (SELECT 1 FROM family_nodes WHERE family_id = ? AND user_id = ?)`
  ).run(uuidv4(), familyId, userId, familyId, userId);
}

/** Tạo gia đình mới; người tạo là admin đầu tiên và gia đình này thành gia đình đang mở của họ. */
export const createFamily = db.transaction((userId: string, name: string): string => {
  const familyId = uuidv4();
  db.prepare('INSERT INTO families (id, name, created_by) VALUES (?, ?, ?)').run(familyId, name, userId);
  addFamilyMember(familyId, userId, 'admin');
  rememberFamily(userId, familyId);
  return familyId;
});

/** Đổi tên gia đình. Trả về false nếu gia đình không còn. */
export function renameFamily(familyId: string, name: string): boolean {
  return db.prepare('UPDATE families SET name = ? WHERE id = ?').run(name, familyId).changes === 1;
}

export interface DeletedFamily {
  name: string;
  /** Tên các file trong uploads/ cần xoá khỏi đĩa SAU khi transaction xong. */
  files: string[];
  /** URL các ảnh của gia đình này lưu trên Garage, cần xoá ở đó SAU khi transaction xong. */
  remoteUrls: string[];
  /** Số hồ sơ không có đăng nhập (chỉ tồn tại trên cây của gia đình này) bị xoá theo. */
  profiles: number;
}

/**
 * Xoá HẲN một gia đình cùng mọi thứ thuộc về nó: cây, quan hệ, bài viết, bình luận, album, ảnh, sự
 * kiện, hội thoại, tin nhắn, thông báo, lời mời, link chia sẻ. Không hoàn tác được.
 *
 *  - Tài khoản có đăng nhập KHÔNG bị xoá: người chỉ ở gia đình này trở thành "chưa có gia đình"
 *    (tạo gia đình mới hoặc nhận lời mời khác); ảnh đại diện, ảnh bìa của họ còn nguyên — kể cả
 *    ảnh có từ trước khi tách gia đình, vốn được ghi nhận cho cả gia đình đầu tiên lẫn chủ ảnh.
 *  - Hồ sơ không có đăng nhập (người thân được tạo trên cây) mà chỉ ở gia đình này thì bị xoá
 *    theo: ngoài cây của gia đình này chúng không tồn tại ở đâu khác và không ai mở lại được.
 *
 * Một transaction: sai ở bước nào thì không có gì bị xoá. Trả về null nếu gia đình không tồn tại,
 * hoặc `expectedName` (tên người thao tác đã gõ để xác nhận) không còn khớp tên hiện tại.
 */
export const deleteFamily = db.transaction((familyId: string, expectedName: string): DeletedFamily | null => {
  const family = db.prepare('SELECT name FROM families WHERE id = ?').get(familyId) as { name: string } | undefined;
  if (!family || family.name !== expectedName) return null;

  const profiles = (db.prepare(
    `SELECT u.id FROM users u
     JOIN family_members fm ON fm.user_id = u.id AND fm.family_id = ?
     WHERE u.email LIKE '%' || ?
       AND NOT EXISTS (SELECT 1 FROM family_members o WHERE o.user_id = u.id AND o.family_id != ?)`
  ).all(familyId, MANAGED_EMAIL_SUFFIX, familyId) as { id: string }[]).map(r => r.id);

  // File của gia đình KHÔNG có chủ (ảnh bài viết, album, tin nhắn) thì xoá. File có chủ là ảnh
  // đại diện / ảnh bìa của một người: chỉ xoá khi chính người đó bị xoá theo (hồ sơ không có
  // đăng nhập); còn lại giữ file, chỉ gỡ khỏi gia đình này.
  const files = (db.prepare('SELECT filename FROM uploads WHERE family_id = ? AND owner_user_id IS NULL')
    .all(familyId) as { filename: string }[]).map(r => r.filename);
  const filesOfProfile = db.prepare('SELECT filename FROM uploads WHERE owner_user_id = ?');
  for (const id of profiles) {
    for (const row of filesOfProfile.all(id) as { filename: string }[]) files.push(row.filename);
  }

  // Ảnh lưu trên Garage không có dòng nào trong `uploads`: gom URL từ chính nội dung sắp bị xoá
  const remote = new Set<string>();
  const addRemote = (value: unknown): void => { if (garageKeyOf(value)) remote.add(value as string); };
  const addMediaJson = (json: string | null): void => {
    let list: unknown;
    try { list = JSON.parse(json ?? '[]'); } catch { return; }
    if (Array.isArray(list)) list.forEach(addRemote);
  };
  const column = <T>(sql: string, ...params: unknown[]): T[] => db.prepare(sql).pluck().all(...params) as T[];
  column<string | null>('SELECT media FROM posts WHERE family_id = ?', familyId).forEach(addMediaJson);
  column<string | null>(
    'SELECT m.media FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.family_id = ?', familyId,
  ).forEach(addMediaJson);
  column<string | null>(
    'SELECT p.url FROM photos p JOIN albums a ON a.id = p.album_id WHERE a.family_id = ?', familyId,
  ).forEach(addRemote);
  column<string | null>('SELECT cover_url FROM albums WHERE family_id = ?', familyId).forEach(addRemote);
  column<string | null>('SELECT avatar FROM conversations WHERE family_id = ?', familyId).forEach(addRemote);
  const profileImages = db.prepare('SELECT avatar, cover_photo FROM users WHERE id = ?');
  for (const id of profiles) {
    const row = profileImages.get(id) as { avatar: string | null; cover_photo: string | null } | undefined;
    addRemote(row?.avatar); addRemote(row?.cover_photo);
  }

  db.prepare('DELETE FROM uploads WHERE family_id = ? AND owner_user_id IS NULL').run(familyId);
  db.prepare('UPDATE uploads SET family_id = NULL WHERE family_id = ?').run(familyId);
  // Bảng calls (lịch sử cuộc gọi) không có khoá ngoại tới hội thoại nên không tự đi theo
  db.prepare('DELETE FROM calls WHERE conversation_id IN (SELECT id FROM conversations WHERE family_id = ?)').run(familyId);
  // Khoá ngoại `family_id ... ON DELETE CASCADE` xoá mọi bảng theo gia đình; bảng con (bình luận,
  // cảm xúc, ảnh, tin nhắn, thành viên hội thoại) đi theo bảng cha.
  db.prepare('DELETE FROM families WHERE id = ?').run(familyId);
  db.prepare('UPDATE users SET last_family_id = NULL WHERE last_family_id = ?').run(familyId);

  const dropUploads = db.prepare('DELETE FROM uploads WHERE owner_user_id = ?');
  const dropProfile = db.prepare(`DELETE FROM users WHERE id = ? AND email LIKE '%' || ?`);
  for (const id of profiles) {
    dropUploads.run(id);
    dropProfile.run(id, MANAGED_EMAIL_SUFFIX);
  }

  // Không dựa hẳn vào cascade: còn sót dòng nào của gia đình này thì huỷ cả thao tác.
  for (const table of [...FAMILY_SCOPED_TABLES, 'family_members', 'uploads']) {
    const left = (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE family_id = ?`).get(familyId) as { n: number }).n;
    if (left !== 0) throw new Error(`Xoá gia đình ${familyId}: bảng ${table} còn ${left} dòng`);
  }
  // Chỉ xoá trên Garage những ảnh không còn dòng nào khác trỏ tới (gia đình khác, người còn tài khoản)
  if (remote.size) {
    const keep = (value: unknown): void => { if (typeof value === 'string') remote.delete(value); };
    const keepMediaJson = (json: string | null): void => {
      try { const list: unknown = JSON.parse(json ?? '[]'); if (Array.isArray(list)) list.forEach(keep); } catch { /* không phải JSON: không trỏ tới ảnh nào */ }
    };
    column<string | null>('SELECT media FROM posts').forEach(keepMediaJson);
    column<string | null>('SELECT media FROM messages').forEach(keepMediaJson);
    for (const sql of [
      'SELECT url FROM photos', 'SELECT cover_url FROM albums', 'SELECT avatar FROM conversations',
      'SELECT avatar FROM users', 'SELECT cover_photo FROM users',
    ]) column<string | null>(sql).forEach(keep);
  }
  return { name: family.name, files, remoteUrls: [...remote], profiles: profiles.length };
});

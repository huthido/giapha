import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { UserInputError } from './safe';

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

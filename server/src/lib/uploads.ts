import fs from 'fs';
import path from 'path';
import db from '../db/database';
import { UPLOAD_DIR } from '../middleware/upload';

/**
 * File lưu trên đĩa (thư mục uploads/, phục vụ qua GET /uploads/<tên>) thuộc về ai. Mỗi file có
 * một dòng trong bảng `uploads`:
 *  - `family_id`: file của một gia đình (ảnh bài viết, album, tin nhắn) — chỉ thành viên gia đình đó tải được;
 *  - `owner_user_id`: ảnh đại diện / ảnh bìa của một người — chính họ và thành viên các gia đình
 *    họ đang ở tải được.
 * File không có dòng nào thì không ai tải được. Ảnh lưu trên Garage (URL https) không qua đây.
 */

const LOCAL_PREFIX = '/uploads/';
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** Tên file trên đĩa của một URL `/uploads/<tên>`; null nếu không phải file lưu trên đĩa. */
export function localUploadName(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith(LOCAL_PREFIX)) return null;
  const name = url.slice(LOCAL_PREFIX.length);
  return SAFE_NAME.test(name) && name !== '.' && name !== '..' ? name : null;
}

/** Ghi nhận các file vừa tải lên là của gia đình này. URL không phải file trên đĩa thì bỏ qua. */
export function recordFamilyUploads(familyId: string, urls: readonly unknown[]): void {
  const insert = db.prepare(
    `INSERT INTO uploads (filename, family_id) VALUES (?, ?)
     ON CONFLICT(filename) DO UPDATE SET family_id = COALESCE(uploads.family_id, excluded.family_id)`
  );
  for (const url of urls) {
    const name = localUploadName(url);
    if (name) insert.run(name, familyId);
  }
}

/** Ghi nhận file vừa tải lên là ảnh đại diện / ảnh bìa của người này. */
export function recordPersonalUpload(ownerUserId: string, url: unknown): void {
  const name = localUploadName(url);
  if (!name) return;
  db.prepare(
    `INSERT INTO uploads (filename, owner_user_id) VALUES (?, ?)
     ON CONFLICT(filename) DO UPDATE SET owner_user_id = excluded.owner_user_id`
  ).run(name, ownerUserId);
}

/**
 * Người `userId` đang mở gia đình `familyId` (null = chưa mở gia đình nào) có được tải file này
 * không: file của chính gia đình đó, ảnh cá nhân của chính họ, hoặc ảnh cá nhân của một thành viên
 * gia đình đó.
 */
export function canReadUpload(session: { userId: string; familyId: string | null }, filename: string): boolean {
  const row = db.prepare('SELECT family_id, owner_user_id FROM uploads WHERE filename = ?').get(filename) as
    { family_id: string | null; owner_user_id: string | null } | undefined;
  if (!row) return false;
  if (row.owner_user_id && row.owner_user_id === session.userId) return true;
  if (!session.familyId) return false;
  if (row.family_id === session.familyId) return true;
  if (!row.owner_user_id) return false;
  return !!db.prepare('SELECT 1 FROM family_members WHERE family_id = ? AND user_id = ?')
    .get(session.familyId, row.owner_user_id);
}

/**
 * Xoá các file trong uploads/ theo tên (dòng trong bảng `uploads` đã được nơi gọi xoá). Tên không
 * hợp lệ bị bỏ qua; file không còn trên đĩa thì coi như đã xoá. Trả về số file xoá được và số
 * file xoá KHÔNG được (đã ghi log) để nơi gọi báo lại.
 */
export function removeUploadFiles(filenames: readonly string[]): { removed: number; failed: number } {
  let removed = 0;
  let failed = 0;
  for (const name of filenames) {
    if (!SAFE_NAME.test(name) || name === '.' || name === '..') continue;
    try {
      fs.unlinkSync(path.join(UPLOAD_DIR, name));
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      failed++;
      console.error(`[uploads] không xoá được file ${name}:`, (err as Error).message);
    }
  }
  return { removed, failed };
}

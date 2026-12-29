import Database from 'better-sqlite3';
import {
  chooseFounder, detachedAccounts, firstFamilyName, DetachedAccount, SCHEMA_VERSION_FAMILIES,
} from '../db/migrate-families';

/**
 * XEM TRƯỚC việc tách gia đình, không sửa gì: mở DB ở chế độ chỉ-đọc và in ra gia đình đầu tiên
 * sẽ mang tên gì, bao nhiêu người vào gia đình đó, và những tài khoản nào sẽ ở trạng thái
 * "chưa có gia đình" (chưa nối vào cây). Nên chạy trên một BẢN SAO của DB production trước khi
 * Redeploy bản có nhiều gia đình.
 *
 *   Trong container:  node server/dist/scripts/xem-truoc-tach-gia-dinh.js /app/data/giapha.db
 *   Trên máy dev:     pnpm --filter ./server exec tsx src/scripts/xem-truoc-tach-gia-dinh.ts <đường dẫn .db>
 *
 * File này cố ý KHÔNG import db/database: import đó sẽ mở và migrate DB thật.
 */

export interface DetachPreview {
  /** true khi DB đã được tách gia đình rồi: không còn gì để xem trước. */
  alreadyMigrated: boolean;
  users: number;
  familyName: string | null;
  founderPromoted: boolean;
  members: number;
  detached: DetachedAccount[];
}

export function previewDetach(dbPath: string): DetachPreview {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const users = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    const version = db.pragma('user_version', { simple: true }) as number;
    if (version >= SCHEMA_VERSION_FAMILIES) {
      return { alreadyMigrated: true, users, familyName: null, founderPromoted: false, members: 0, detached: [] };
    }
    const founder = chooseFounder(db);
    const detached = founder ? detachedAccounts(db, [founder.id]) : [];
    return {
      alreadyMigrated: false,
      users,
      familyName: founder ? firstFamilyName(founder.name) : null,
      founderPromoted: founder?.promoted ?? false,
      members: users - detached.length,
      detached,
    };
  } finally {
    db.close();
  }
}

function main(): void {
  const dbPath = process.argv[2];
  if (!dbPath) {
    console.error('Cách dùng: xem-truoc-tach-gia-dinh <đường dẫn tới file .db>');
    process.exit(2);
  }
  const preview = previewDetach(dbPath);
  if (preview.alreadyMigrated) {
    console.log('DB này đã được tách gia đình rồi, không còn gì để xem trước.');
    return;
  }
  if (!preview.familyName) {
    console.log('DB chưa có người dùng nào: sẽ không có gia đình nào được tạo.');
    return;
  }
  console.log(`Gia đình đầu tiên: "${preview.familyName}"`);
  if (preview.founderPromoted) console.log('CẢNH BÁO: DB không có admin nào; tài khoản lâu nhất sẽ được đặt làm admin.');
  console.log(`Người dùng: ${preview.users}; vào gia đình đầu tiên: ${preview.members}; chưa nối vào cây (bị tách): ${preview.detached.length}`);
  for (const d of preview.detached) {
    console.log(`  - ${d.name} | ${d.email} | tạo ${d.created_at ?? '?'} | ${d.id}`);
  }
  if (preview.detached.length) {
    console.log('Những tài khoản trên giữ nguyên tài khoản và nội dung đã đăng; muốn giữ ai trong gia đình thì nối quan hệ cho họ TRƯỚC khi Redeploy, hoặc mời lại bằng link mời sau đó.');
  }
}

if (require.main === module) main();

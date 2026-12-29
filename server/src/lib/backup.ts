import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import db, { DB_PATH } from '../db/database';
import { DB_BACKUP_KEEP } from '../config';

/**
 * Sao lưu SQLite hằng ngày vào `data/backups/giapha-YYYY-MM-DD.db` (ngày theo UTC), giữ
 * DB_BACKUP_KEEP bản mới nhất.
 *
 * Vì sao cần: chép thẳng `giapha.db` trong lúc server đang chạy có thể ra một file hỏng, vì dữ
 * liệu mới ghi còn nằm trong `giapha.db-wal`. Bản ở đây được tạo bằng cơ chế sao lưu trực tuyến
 * của SQLite nên luôn nhất quán, là MỘT file tự đứng được (không cần -wal/-shm đi kèm), và đã
 * qua kiểm tra toàn vẹn trước khi được nhận.
 *
 * Giới hạn: bản sao nằm CÙNG volume với DB. Nó cứu được dữ liệu khi xoá nhầm, migration hỏng
 * hay file DB hỏng, nhưng KHÔNG cứu được khi mất cả volume hoặc cả máy chủ. Muốn vậy thì quy trình
 * sao lưu ra ngoài máy chủ phải chép thêm thư mục này đi.
 *
 * Khôi phục:
 *   1. Dừng server.
 *   2. Chép `data/backups/giapha-<ngày>.db` đè lên `data/giapha.db`.
 *   3. Xoá `data/giapha.db-wal` và `data/giapha.db-shm` nếu còn (chúng thuộc về DB cũ).
 *   4. Khởi động lại server.
 */
export const BACKUP_DIR = path.join(path.dirname(DB_PATH), 'backups');

const BACKUP_NAME = /^giapha-\d{4}-\d{2}-\d{2}\.db$/;
/** Mỗi giờ xem đã có bản của hôm nay chưa: lần hỏng được thử lại sau một giờ, không phải sau một ngày. */
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** Tên các bản sao lưu đang có, cũ trước mới sau. Thư mục chưa tồn tại thì coi như chưa có bản nào. */
export function listBackups(): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(BACKUP_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return names.filter(name => BACKUP_NAME.test(name)).sort();
}

/**
 * Bản mới nhất và số ngày (UTC) từ ngày của nó tới hôm nay; null nếu chưa có bản nào.
 * 0 là bản của hôm nay, 1 là của hôm qua. Từ 2 trở lên nghĩa là ít nhất một ngày đã không có bản.
 */
export function latestBackup(now: Date = new Date()): { name: string; ageDays: number } | null {
  const names = listBackups();
  if (names.length === 0) return null;
  const name = names[names.length - 1];
  const day = Date.parse(`${name.slice('giapha-'.length, -'.db'.length)}T00:00:00Z`);
  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  return { name, ageDays: Math.round((today - day) / 86_400_000) };
}

/**
 * Đưa bản sao về dạng một file tự đứng được rồi kiểm tra toàn vẹn. Bản sao thừa hưởng chế độ WAL
 * của DB gốc; để nguyên thì mỗi lần mở nó lại sinh file -wal/-shm bên cạnh.
 */
function finalizeAndVerify(file: string): void {
  const copy = new Database(file, { fileMustExist: true });
  try {
    copy.pragma('journal_mode = DELETE');
    const rows = copy.pragma('quick_check') as { quick_check: string }[];
    if (rows.length !== 1 || rows[0].quick_check !== 'ok') {
      throw new Error(`Bản sao không qua kiểm tra toàn vẹn: ${rows.map(r => r.quick_check).join('; ')}`);
    }
  } finally {
    copy.close();
  }
}

/** Xoá bản cũ, chỉ giữ `keep` bản mới nhất. Chỉ gọi SAU khi bản mới đã được nhận. */
function pruneOldBackups(keep: number): void {
  const names = listBackups();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    try {
      fs.rmSync(path.join(BACKUP_DIR, name));
    } catch (err) {
      // Không xoá được bản cũ thì chỉ tốn chỗ, bản mới vẫn an toàn: ghi lại rồi đi tiếp
      console.error(`[backup] Không xoá được bản cũ ${name}`, err);
    }
  }
}

let running = false;

/**
 * Tạo bản sao lưu của hôm nay nếu chưa có. Trả về tên bản vừa tạo, hoặc null nếu hôm nay đã có
 * bản rồi hoặc một lần sao lưu khác đang chạy. Lỗi được ném ra cho nơi gọi.
 */
export async function backupIfDue(keep: number = DB_BACKUP_KEEP): Promise<string | null> {
  if (running) return null;
  running = true;
  try {
    const name = `giapha-${new Date().toISOString().slice(0, 10)}.db`;
    const target = path.join(BACKUP_DIR, name);
    if (fs.existsSync(target)) return null;

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    // Ghi ra file tạm rồi mới đổi tên: một bản mang tên chính thức luôn là bản đã hoàn chỉnh
    // và đã kiểm tra, kể cả khi server bị tắt giữa chừng.
    const tmp = `${target}.tmp`;
    const removeTmp = () => {
      for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(tmp + suffix, { force: true });
    };
    removeTmp(); // phần dở của một lần chạy bị ngắt trước đó
    try {
      await db.backup(tmp);
      finalizeAndVerify(tmp);
      fs.renameSync(tmp, target);
    } catch (err) {
      try {
        removeTmp();
      } catch (cleanupErr) {
        console.error('[backup] Không dọn được file tạm', cleanupErr);
      }
      throw err;
    }
    pruneOldBackups(keep);
    return name;
  } finally {
    running = false;
  }
}

function describeLatestForLog(): string {
  try {
    const latest = latestBackup();
    if (!latest) return 'CHƯA CÓ bản sao lưu nào.';
    return `Bản tốt gần nhất: ${latest.name} (${latest.ageDays} ngày trước).`;
  } catch (err) {
    return `Không đọc được thư mục sao lưu (${(err as Error).message}).`;
  }
}

async function runScheduled(): Promise<void> {
  try {
    const name = await backupIfDue();
    if (name) {
      const sizeKb = Math.round(fs.statSync(path.join(BACKUP_DIR, name)).size / 1024);
      console.log(`[backup] Đã sao lưu ${name} (${sizeKb} KB), đang giữ ${listBackups().length} bản`);
    }
  } catch (err) {
    // Không làm sập server vì sao lưu hỏng; lần kiểm tra sau một giờ sẽ thử lại.
    // Ghi kèm bản tốt gần nhất: đọc một dòng log là biết đã mất bao nhiêu ngày sao lưu.
    console.error(`[backup] Sao lưu thất bại, sẽ thử lại sau một giờ. ${describeLatestForLog()}`, err);
  }
}

/** Bắt đầu sao lưu định kỳ: chạy ngay một lần, rồi mỗi giờ kiểm tra lại. */
export function startBackupSchedule(): void {
  if (DB_BACKUP_KEEP === 0) return;
  void runScheduled();
  // unref: hẹn giờ này không được giữ tiến trình sống khi server đang tắt
  setInterval(() => void runScheduled(), CHECK_INTERVAL_MS).unref();
}

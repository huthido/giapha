import Database, { Database as DatabaseType } from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { migrateFamilies } from './migrate-families';
import { installFamilyGuards } from './family-guards';

export const DB_PATH = path.join(process.cwd(), 'data', 'giapha.db');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db: DatabaseType = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const schema = fs.readFileSync(SCHEMA_PATH, 'utf-8');
db.exec(schema);

// Migration: add `role` column to users if it predates it.
const userColumns = db.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
if (!userColumns.some(c => c.name === 'role')) {
  db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'`);
}

// Migration: widen UNIQUE constraint on relationships from (user_id, related_user_id)
// to (user_id, related_user_id, relation_type) so two people can share multiple roles.
const relSql = (db.prepare(
  `SELECT sql FROM sqlite_master WHERE type='table' AND name='relationships'`
).get() as { sql: string } | undefined)?.sql ?? '';
if (!relSql.includes('relation_type')) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relationships_v2 (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      related_user_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (related_user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(user_id, related_user_id, relation_type)
    );
    INSERT OR IGNORE INTO relationships_v2 SELECT * FROM relationships;
    DROP TABLE relationships;
    ALTER TABLE relationships_v2 RENAME TO relationships;
    CREATE INDEX IF NOT EXISTS idx_relationships_user ON relationships(user_id);
  `);
}

// Migration: OAuth provider IDs on users
const userColsOAuth = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
if (!userColsOAuth.some(c => c.name === 'google_id')) {
  db.exec('ALTER TABLE users ADD COLUMN google_id TEXT');
}
if (!userColsOAuth.some(c => c.name === 'facebook_id')) {
  db.exec('ALTER TABLE users ADD COLUMN facebook_id TEXT');
}
if (!userColsOAuth.some(c => c.name === 'oauth_avatar')) {
  db.exec('ALTER TABLE users ADD COLUMN oauth_avatar TEXT');
}

// Migration: managed_by column on users (for child accounts created by parents)
const userCols2 = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
if (!userCols2.some(c => c.name === 'managed_by')) {
  db.exec('ALTER TABLE users ADD COLUMN managed_by TEXT');
}

// Migration: relationship_requests table
db.exec(`
  CREATE TABLE IF NOT EXISTS relationship_requests (
    id TEXT PRIMARY KEY,
    from_user_id TEXT NOT NULL,
    to_user_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    message TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (from_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (to_user_id) REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(from_user_id, to_user_id, relation_type)
  );
  CREATE INDEX IF NOT EXISTS idx_rel_req_to ON relationship_requests(to_user_id, status);
  CREATE INDEX IF NOT EXISTS idx_rel_req_from ON relationship_requests(from_user_id, status);
`);

// Migration: nhãn chiều ngược của yêu cầu quan hệ (để ghi đúng khi được chấp nhận)
const relReqCols = db.prepare('PRAGMA table_info(relationship_requests)').all() as { name: string }[];
if (!relReqCols.some(c => c.name === 'reverse_type')) {
  db.exec('ALTER TABLE relationship_requests ADD COLUMN reverse_type TEXT');
}
// Migration: yêu cầu ĐỔI loại quan hệ — loại cũ sẽ bị thay khi yêu cầu được chấp nhận
if (!relReqCols.some(c => c.name === 'replaces_type')) {
  db.exec('ALTER TABLE relationship_requests ADD COLUMN replaces_type TEXT');
}

// Migration: extended user profile fields
const existingCols = (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map(c => c.name);
const addIfMissing = (col: string, def: string) => {
  if (!existingCols.includes(col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
};
addIfMissing('gender',     'TEXT');
addIfMissing('hometown',   'TEXT');
addIfMissing('occupation', 'TEXT');
// Đổi mật khẩu: token_version tăng mỗi lần đổi để thu hồi mọi phiên đăng nhập cũ (JWT mang số
// này); password_set_by_other = 1 khi mật khẩu do người tạo hồ sơ đặt hộ, về 0 khi chủ tự đổi.
addIfMissing('token_version', 'INTEGER NOT NULL DEFAULT 0');
if (!existingCols.includes('password_set_by_other')) {
  // Chạy một lần lúc thêm cột: trước đây chưa có chức năng đổi mật khẩu, nên mọi hồ sơ do người
  // khác tạo mà đã có mật khẩu thật (chuỗi băm bcrypt) đều đang dùng mật khẩu người tạo đặt.
  // Thêm cột và đánh dấu trong CÙNG một transaction: nếu bước đánh dấu hỏng thì cột cũng chưa
  // được thêm, lần khởi động sau làm lại cả hai (không thì các tài khoản đó không bao giờ được nhắc).
  const flagged = db.transaction(() => {
    db.exec('ALTER TABLE users ADD COLUMN password_set_by_other INTEGER NOT NULL DEFAULT 0');
    return db.prepare(
      `UPDATE users SET password_set_by_other = 1 WHERE managed_by IS NOT NULL AND password LIKE '$2%'`
    ).run().changes;
  })();
  if (flagged > 0) console.log(`[db] ${flagged} tài khoản đang dùng mật khẩu do người tạo hồ sơ đặt: sẽ được nhắc đổi`);
}
// password_known_by_other = 1 khi mật khẩu từng do NGƯỜI KHÁC đặt (quản trị viên đặt lại, người tạo
// hồ sơ đặt hộ / cấp đăng nhập). Khác password_set_by_other ở chỗ cờ này KHÔNG BAO GIỜ về 0: người
// đặt hộ biết mật khẩu nên cũng tự "đổi" được rồi đưa mật khẩu mới cho chủ tài khoản, và máy chủ
// không phân biệt được hai người. Tài khoản mang cờ phải đặt mật khẩu mới mỗi lần vào / tạo một
// gia đình (lib/passwords.ts), để mật khẩu người của gia đình cũ từng biết không mở được gia đình mới.
if (!existingCols.includes('password_known_by_other')) {
  // Thêm cột và đánh dấu trong cùng một transaction (lý do như password_set_by_other ở trên).
  // Lịch sử trước đây không được ghi lại, nên đánh dấu RỘNG: tài khoản đang được nhắc đổi, hồ sơ
  // do người khác tạo mà đã có mật khẩu thật, và mọi tài khoản có token_version > 0. Số đó chỉ
  // tăng khi quản trị viên đặt lại hoặc chủ tài khoản tự đổi mật khẩu; tài khoản được đặt lại rồi
  // tự đổi (password_set_by_other đã về 0) không phân biệt được với tài khoản chỉ tự đổi, mà
  // theo quy tắc mới thì tự đổi không xoá được dấu. Đánh dấu thừa chỉ làm người đó phải đặt mật
  // khẩu mới khi vào / tạo một gia đình; đánh dấu thiếu là để sót đúng lỗ hổng cột này chặn.
  const marked = db.transaction(() => {
    db.exec('ALTER TABLE users ADD COLUMN password_known_by_other INTEGER NOT NULL DEFAULT 0');
    return db.prepare(
      `UPDATE users SET password_known_by_other = 1
       WHERE password LIKE '$2%' AND (password_set_by_other = 1 OR managed_by IS NOT NULL OR token_version > 0)`
    ).run().changes;
  })();
  if (marked > 0) console.log(`[db] ${marked} tài khoản có mật khẩu người khác có thể từng biết: sẽ phải đặt mật khẩu mới khi vào hoặc tạo một gia đình`);
}
addIfMissing('death_date', 'TEXT');

// Migration: branches table
db.exec(`
  CREATE TABLE IF NOT EXISTS branches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    root_user_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (root_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by)   REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_branches_root ON branches(root_user_id);
`);

// Migration: tree_shares table
db.exec(`
  CREATE TABLE IF NOT EXISTS tree_shares (
    id TEXT PRIMARY KEY,
    token TEXT UNIQUE NOT NULL,
    created_by TEXT NOT NULL,
    branch_id TEXT,
    title TEXT,
    password_hash TEXT,
    expires_at TEXT,
    status TEXT DEFAULT 'active',
    view_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (branch_id)  REFERENCES branches(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tree_share_token   ON tree_shares(token);
  CREATE INDEX IF NOT EXISTS idx_tree_share_creator ON tree_shares(created_by);
`);

// Migration: phạm vi của link chia sẻ ('all' | 'branch'), ghi lúc tạo.
// branch_id là ON DELETE SET NULL nên không đủ để phân biệt "chia sẻ toàn cây"
// với "chia sẻ một nhánh đã bị xoá". Link tạo TRƯỚC bản này mà branch_id NULL vì thế không
// xác định được phạm vi → đánh dấu 'legacy' và ngừng phục vụ (người tạo tạo lại link), thay
// vì đoán là 'all' rồi tiếp tục lộ cả cây qua một link vốn chỉ dành cho một nhánh.
const shareCols = db.prepare('PRAGMA table_info(tree_shares)').all() as { name: string }[];
if (!shareCols.some(c => c.name === 'scope')) {
  db.exec('ALTER TABLE tree_shares ADD COLUMN scope TEXT');
}
// Bước phân loại chạy ĐÚNG MỘT LẦN, đánh dấu bằng PRAGMA user_version chứ không dựa vào
// việc cột đã tồn tại hay chưa: một DB đã có cột `scope` từ bản dựng trước vẫn phải được
// phân loại lại, còn link tạo sau mốc này (scope ghi lúc tạo) thì không bị đụng tới nữa.
const SCHEMA_VERSION_SHARE_SCOPE = 1;
if ((db.pragma('user_version', { simple: true }) as number) < SCHEMA_VERSION_SHARE_SCOPE) {
  db.transaction(() => {
    db.prepare("UPDATE tree_shares SET scope = 'branch' WHERE branch_id IS NOT NULL").run();
    const legacy = db.prepare("UPDATE tree_shares SET scope = 'legacy' WHERE branch_id IS NULL").run();
    db.pragma(`user_version = ${SCHEMA_VERSION_SHARE_SCOPE}`);
    if (legacy.changes > 0) {
      console.warn(
        `[migration] ${legacy.changes} link chia sẻ cũ không gắn nhánh đã bị ngừng (scope='legacy'): ` +
        'không xác định được chúng là link toàn cây hay link của nhánh đã xoá. Người tạo cần tạo link mới.'
      );
    }
  })();
}

// Migration: invite_tokens table
db.exec(`
  CREATE TABLE IF NOT EXISTS invite_tokens (
    id TEXT PRIMARY KEY,
    token TEXT UNIQUE NOT NULL,
    created_by TEXT NOT NULL,
    relation_type TEXT,
    invitee_name TEXT,
    invitee_dob TEXT,
    invitee_gender TEXT,
    message TEXT,
    expires_at TEXT NOT NULL,
    used_by TEXT,
    used_at TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (used_by)    REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_invite_token   ON invite_tokens(token);
  CREATE INDEX IF NOT EXISTS idx_invite_creator ON invite_tokens(created_by);
`);

// Migration: events table
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    date TEXT NOT NULL,
    end_date TEXT,
    description TEXT,
    type TEXT NOT NULL DEFAULT 'family',
    user_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id)    REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_events_date    ON events(date);
  CREATE INDEX IF NOT EXISTS idx_events_user    ON events(user_id);
  CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_by);
`);

// Migration: tách thành nhiều gia đình riêng (db/migrate-families.ts). Chạy đúng một lần, khi
// user_version còn ở bản trước: chép DB ra data/backups/giapha-truoc-nhieu-gia-dinh-<giờ>.db
// (tên này không thuộc các bản sao hằng ngày của lib/backup nên không bị dọn theo ngày), rồi đổi
// cấu trúc và gom dữ liệu cũ vào một gia đình trong MỘT transaction có kiểm lại. Không chép được,
// hoặc kiểm không đạt, thì lỗi ném ra ở đây làm server DỪNG khởi động với DB còn nguyên như cũ —
// không chạy tiếp trên một DB dở dang. Quay lui sau khi đã migrate: khôi phục bản chép đó theo
// hướng dẫn trong lib/backup.ts rồi chạy lại bản mã cũ.
// Hai thư mục phải khớp BACKUP_DIR (lib/backup.ts) và UPLOAD_DIR (middleware/upload.ts); không
// import từ đó được vì cả hai đều nạp file này.
migrateFamilies(db, {
  backupDir: path.join(dataDir, 'backups'),
  uploadDir: path.join(process.cwd(), 'uploads'),
});
// Chỉ mục và trigger chặn ghi sai gia đình: dựng lại ở mỗi lần khởi động cho khớp với mã đang chạy
installFamilyGuards(db);

export default db;

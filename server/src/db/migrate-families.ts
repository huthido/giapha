import Database, { Database as DatabaseType } from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { MANAGED_EMAIL_SUFFIX } from '../lib/relations';
import { FAMILY_SCOPED_TABLES } from './family-guards';

/**
 * Migration "nhiều gia đình": chuyển DB từ một không gian chung sang nhiều gia đình tách biệt.
 *
 * - Chạy ĐÚNG MỘT LẦN, đánh dấu bằng PRAGMA user_version (1 → 2). Lần chạy sau không đụng gì.
 * - Mọi thay đổi (đổi cấu trúc lẫn gán dữ liệu) nằm trong MỘT transaction: hỏng ở bất kỳ bước nào
 *   thì DB còn nguyên như trước và hàm ném lỗi — nơi gọi phải dừng khởi động, không chạy tiếp.
 * - DB đang có người dùng thì trước khi đổi bất cứ thứ gì, chép nguyên DB ra một file riêng.
 *   Không chép được thì không migrate.
 * - Dữ liệu cũ gom vào một gia đình đầu tiên. Tài khoản chưa nối vào cây (xem `detachedAccounts`)
 *   giữ nguyên tài khoản nhưng không là thành viên; nội dung họ đã đăng ở lại gia đình đó.
 * - KHÔNG dòng nào bị xoá hay đổi trạng thái. Hệ quả mà tầng route phải gánh (và bộ thử cách ly
 *   kiểm): node trên cây, yêu cầu quan hệ đang chờ, lời mời và link chia sẻ của một người KHÔNG
 *   còn là thành viên vẫn nằm trong DB nhưng không có hiệu lực — route chỉ hiện / duyệt yêu cầu
 *   khi cả hai đầu còn là thành viên, chỉ phục vụ lời mời và link chia sẻ khi người tạo còn là
 *   thành viên. Người đó được mời lại thì những thứ này có hiệu lực trở lại.
 *
 * Quay lui: mã cũ không chạy được trên DB đã migrate. Cần quay lui thì dừng server, chép file
 * `giapha-truoc-nhieu-gia-dinh-*.db` đè lên `giapha.db` (xoá `giapha.db-wal`, `giapha.db-shm`)
 * rồi chạy lại bản mã cũ.
 */

export const SCHEMA_VERSION_FAMILIES = 2;
const SCHEMA_VERSION_BEFORE = 1;

export const PRE_MIGRATION_BACKUP_PREFIX = 'giapha-truoc-nhieu-gia-dinh-';
const PRE_MIGRATION_BACKUP_KEEP = 5;
const PARTIAL_SUFFIX = '.dang-ghi';

/** Các bảng có trước migration: số dòng của chúng không được đổi. */
const LEGACY_TABLES = [
  'users', 'family_nodes', 'relationships', 'relationship_requests', 'posts', 'reactions',
  'comments', 'conversations', 'conversation_members', 'messages', 'albums', 'photos',
  'notifications', 'calls', 'branches', 'events', 'tree_shares', 'invite_tokens',
] as const;

/** Bảng chỉ cần thêm cột `family_id` (không đổi ràng buộc UNIQUE). */
const ADD_FAMILY_COLUMN = [
  'posts', 'albums', 'events', 'conversations', 'branches', 'invite_tokens', 'tree_shares', 'notifications',
] as const;

const NEW_TABLES_SQL = `
  CREATE TABLE families (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  );

  -- Hồ sơ được quản lý (chưa có đăng nhập) cũng là một dòng thành viên.
  CREATE TABLE family_members (
    family_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    joined_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (family_id, user_id),
    FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  -- File lưu trên đĩa (thư mục uploads/) thuộc về ai: family_id cho ảnh bài viết / album / tin nhắn,
  -- owner_user_id cho ảnh đại diện và ảnh bìa. File không có dòng ở đây thì không ai tải được.
  CREATE TABLE uploads (
    filename TEXT PRIMARY KEY,
    family_id TEXT,
    owner_user_id TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE SET NULL,
    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL
  );
`;

/** Ba bảng phải dựng lại vì ràng buộc UNIQUE đổi theo gia đình. */
const REBUILDS: { table: string; columns: string[]; ddl: string }[] = [
  {
    table: 'family_nodes',
    columns: ['id', 'user_id', 'parent_node_id', 'spouse_node_id', 'generation', 'pos_x', 'pos_y'],
    ddl: `CREATE TABLE family_nodes__new (
      id TEXT PRIMARY KEY,
      family_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      parent_node_id TEXT,
      spouse_node_id TEXT,
      generation INTEGER DEFAULT 0,
      pos_x REAL DEFAULT 0,
      pos_y REAL DEFAULT 0,
      FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(family_id, user_id)
    )`,
  },
  {
    table: 'relationships',
    columns: ['id', 'user_id', 'related_user_id', 'relation_type'],
    ddl: `CREATE TABLE relationships__new (
      id TEXT PRIMARY KEY,
      family_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      related_user_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (related_user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(family_id, user_id, related_user_id, relation_type)
    )`,
  },
  {
    table: 'relationship_requests',
    columns: ['id', 'from_user_id', 'to_user_id', 'relation_type', 'message', 'status', 'created_at', 'reverse_type', 'replaces_type'],
    ddl: `CREATE TABLE relationship_requests__new (
      id TEXT PRIMARY KEY,
      family_id TEXT NOT NULL,
      from_user_id TEXT NOT NULL,
      to_user_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      message TEXT,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now')),
      reverse_type TEXT,
      replaces_type TEXT,
      FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE,
      FOREIGN KEY (from_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (to_user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(family_id, from_user_id, to_user_id, relation_type)
    )`,
  },
];

export interface DetachedAccount { id: string; name: string; email: string; created_at: string | null }

export interface MigrateFamiliesOptions {
  /** Thư mục để chép DB trước khi migrate (production: data/backups). */
  backupDir: string;
  /** Thư mục file tải lên, để ghi nhận file đang có vào bảng `uploads`. */
  uploadDir: string;
  log?: (message: string) => void;
}

export interface MigrateFamiliesResult {
  /** false khi DB đã ở phiên bản mới: không có gì được đổi. */
  migrated: boolean;
  /** Gia đình đầu tiên vừa tạo; null khi DB chưa có người dùng nào. */
  familyId: string | null;
  familyName: string | null;
  detached: DetachedAccount[];
  backupPath: string | null;
}

function tableExists(db: DatabaseType, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function columnNames(db: DatabaseType, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
}

function count(db: DatabaseType, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/**
 * Tài khoản sẽ KHÔNG được đưa vào gia đình đầu tiên: người chưa nối vào cây gia phả.
 * Cụ thể là tài khoản thoả TẤT CẢ các điều sau:
 *  - không phải admin;
 *  - tự đăng ký (không do ai tạo hộ) và có đăng nhập thật;
 *  - không có dòng quan hệ nào, ở cả hai chiều;
 *  - không tạo / quản lý hồ sơ nào;
 *  - node trên cây không gắn cha / vợ-chồng và không node nào gắn vào nó.
 * Chạy được trên DB kiểu cũ (dùng cho script xem trước) lẫn trong lúc migrate.
 */
export function detachedAccounts(db: DatabaseType, keepIds: string[] = []): DetachedAccount[] {
  const rows = db.prepare(
    `SELECT u.id, u.name, u.email, u.created_at
     FROM users u
     WHERE COALESCE(u.role, 'member') != 'admin'
       AND u.managed_by IS NULL
       AND lower(u.email) NOT LIKE '%' || ?
       AND NOT EXISTS (SELECT 1 FROM relationships r WHERE r.user_id = u.id)
       AND NOT EXISTS (SELECT 1 FROM relationships r WHERE r.related_user_id = u.id)
       AND NOT EXISTS (SELECT 1 FROM users c WHERE c.managed_by = u.id)
       AND NOT EXISTS (
         SELECT 1 FROM family_nodes n
         WHERE n.user_id = u.id AND (n.parent_node_id IS NOT NULL OR n.spouse_node_id IS NOT NULL))
       AND NOT EXISTS (
         SELECT 1 FROM family_nodes mine
         JOIN family_nodes other ON other.parent_node_id = mine.id OR other.spouse_node_id = mine.id
         WHERE mine.user_id = u.id)
     ORDER BY u.created_at, u.id`
  ).all(MANAGED_EMAIL_SUFFIX) as DetachedAccount[];
  const keep = new Set(keepIds);
  return rows.filter(r => !keep.has(r.id));
}

interface FounderChoice { id: string; name: string; created_at: string | null; promoted: boolean }

/**
 * Người đứng tên gia đình đầu tiên (và là quản trị máy chủ): admin tạo sớm nhất. DB cũ không có
 * admin nào thì lấy tài khoản có đăng nhập thật tạo sớm nhất và nâng làm admin của gia đình đó.
 */
export function chooseFounder(db: DatabaseType): FounderChoice | null {
  const pick = (where: string, params: unknown[] = []) => db.prepare(
    `SELECT id, name, created_at FROM users WHERE ${where} ORDER BY created_at, id LIMIT 1`
  ).get(...params) as { id: string; name: string; created_at: string | null } | undefined;

  const admin = pick(`role = 'admin'`);
  if (admin) return { ...admin, promoted: false };
  const fallback = pick(`lower(email) NOT LIKE '%' || ?`, [MANAGED_EMAIL_SUFFIX]) ?? pick('1 = 1');
  return fallback ? { ...fallback, promoted: true } : null;
}

export function firstFamilyName(founderName: string): string {
  return `Gia đình ${founderName.trim()}`.slice(0, 100);
}

// ── Sao lưu trước khi migrate ────────────────────────────────────────────────────────────────

function createPreMigrationBackup(db: DatabaseType, backupDir: string, log: (m: string) => void): string {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `${PRE_MIGRATION_BACKUP_PREFIX}${stamp}.db`);
  // Ghi ra tên tạm, kiểm đạt rồi mới đổi sang tên chính thức: file mang tên chính thức luôn là
  // một bản sao đã kiểm, người vận hành không thể khôi phục nhầm từ một bản dở dang.
  const partial = `${target}${PARTIAL_SUFFIX}`;
  try {
    db.prepare('VACUUM INTO ?').run(partial);
    const copy = new Database(partial, { readonly: true, fileMustExist: true });
    try {
      const check = copy.pragma('quick_check', { simple: true });
      if (check !== 'ok') throw new Error(`bản sao lưu không lành lặn: ${String(check)}`);
      for (const table of LEGACY_TABLES) {
        const [original, copied] = [count(db, table), count(copy, table)];
        if (original !== copied) {
          throw new Error(`bản sao lưu thiếu dữ liệu ở bảng ${table}: ${copied}/${original} dòng`);
        }
      }
    } finally {
      copy.close();
    }
    fs.renameSync(partial, target);
  } catch (err) {
    // Bỏ file dở dang; lỗi lúc xoá chỉ ghi lại, lỗi được ném ra vẫn là lỗi gốc.
    try {
      fs.rmSync(partial, { force: true });
    } catch (cleanupErr) {
      log(`[migration] Không xoá được bản sao lưu dở dang ${partial}: ${String(cleanupErr)}`);
    }
    throw new Error(`[migration] Không tạo được bản sao DB trước khi tách gia đình (${target}): ${(err as Error).message}`, { cause: err });
  }
  log(`[migration] Đã chép DB trước khi tách gia đình: ${target}`);

  // Migration hỏng rồi server khởi động lại nhiều lần thì mỗi lần thêm một bản: chỉ giữ vài bản
  // mới nhất. Dọn dẹp là phụ: bản sao mới đã an toàn, nên không xoá được file cũ (đang bị mở, sai
  // quyền…) thì chỉ ghi lại rồi đi tiếp, không vì thế mà chặn migration.
  let files: string[] = [];
  try {
    files = fs.readdirSync(backupDir);
  } catch (err) {
    log(`[migration] Không liệt kê được ${backupDir} để dọn bản sao cũ: ${String(err)}`);
  }
  const official = files.filter(name => name.startsWith(PRE_MIGRATION_BACKUP_PREFIX) && name.endsWith('.db'));
  const stale = [
    ...official.sort().reverse().slice(PRE_MIGRATION_BACKUP_KEEP),
    // File dở dang của một lần chạy trước bị ngắt giữa chừng (mất điện, bị kill)
    ...files.filter(name => name.startsWith(PRE_MIGRATION_BACKUP_PREFIX) && name.endsWith(PARTIAL_SUFFIX)),
  ];
  for (const name of stale) {
    try {
      fs.unlinkSync(path.join(backupDir, name));
    } catch (err) {
      log(`[migration] Không xoá được bản sao cũ ${name}: ${String(err)}`);
    }
  }
  return target;
}

// ── Đổi cấu trúc ─────────────────────────────────────────────────────────────────────────────

function applyStructure(db: DatabaseType, familyId: string | null): void {
  db.exec(NEW_TABLES_SQL);

  db.exec('ALTER TABLE users ADD COLUMN is_server_admin INTEGER NOT NULL DEFAULT 0');
  db.exec('ALTER TABLE users ADD COLUMN last_family_id TEXT');
  for (const table of ADD_FAMILY_COLUMN) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN family_id TEXT REFERENCES families(id) ON DELETE CASCADE`);
  }

  for (const { table, columns, ddl } of REBUILDS) {
    // Bảng cũ có cột lạ (không nằm trong danh sách chép) thì dừng: dựng lại sẽ làm mất cột đó.
    const actual = columnNames(db, table);
    const unknown = actual.filter(c => !columns.includes(c));
    const missing = columns.filter(c => !actual.includes(c));
    if (unknown.length || missing.length) {
      throw new Error(
        `bảng ${table} không đúng hình dạng mong đợi (cột lạ: ${unknown.join(', ') || 'không'}; ` +
        `cột thiếu: ${missing.join(', ') || 'không'})`
      );
    }
    const cols = columns.join(', ');
    db.exec(ddl);
    db.prepare(`INSERT INTO ${table}__new (family_id, ${cols}) SELECT ?, ${cols} FROM ${table}`).run(familyId);
    // Đối chiếu từng dòng trước khi bỏ bảng cũ
    const lost = db.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT ${cols} FROM ${table} EXCEPT SELECT ${cols} FROM ${table}__new)`
    ).get() as { n: number };
    if (lost.n !== 0 || count(db, table) !== count(db, `${table}__new`)) {
      throw new Error(`chép bảng ${table} sang cấu trúc mới không khớp dữ liệu cũ`);
    }
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}__new RENAME TO ${table}`);
  }
}

// ── Gán dữ liệu cũ vào gia đình đầu tiên ─────────────────────────────────────────────────────

const LOCAL_UPLOAD = /\/uploads\/([A-Za-z0-9._-]+)/g;

function localUploadNames(value: string | null): string[] {
  if (!value) return [];
  return [...value.matchAll(LOCAL_UPLOAD)].map(m => m[1]).filter(name => name !== '.' && name !== '..');
}

function backfillUploads(db: DatabaseType, familyId: string, uploadDir: string): void {
  const insert = db.prepare(
    `INSERT INTO uploads (filename, family_id, owner_user_id) VALUES (?, ?, ?)
     ON CONFLICT(filename) DO UPDATE SET owner_user_id = COALESCE(uploads.owner_user_id, excluded.owner_user_id)`
  );
  // Mọi file có từ trước đều đã hiện với cả không gian chung, nên đều thuộc gia đình đầu tiên;
  // ảnh đại diện / ảnh bìa ghi thêm chủ để đi theo người đó sang gia đình khác.
  const personal = db.prepare(
    `SELECT id, avatar, cover_photo FROM users WHERE avatar LIKE '%/uploads/%' OR cover_photo LIKE '%/uploads/%'`
  ).all() as { id: string; avatar: string | null; cover_photo: string | null }[];
  for (const u of personal) {
    for (const name of [...localUploadNames(u.avatar), ...localUploadNames(u.cover_photo)]) insert.run(name, familyId, u.id);
  }

  const sources: [table: string, column: string][] = [
    ['posts', 'media'], ['messages', 'media'], ['photos', 'url'], ['albums', 'cover_url'], ['conversations', 'avatar'],
  ];
  for (const [table, column] of sources) {
    // .all() chứ không .iterate(): better-sqlite3 không cho ghi khi kết nối còn đang duyệt dở một
    // truy vấn. Chỉ lấy những dòng có file lưu trên đĩa nên danh sách nhỏ.
    const rows = db.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${column} LIKE '%/uploads/%'`).all() as
      { v: string | null }[];
    for (const row of rows) {
      for (const name of localUploadNames(row.v)) insert.run(name, familyId, null);
    }
  }

  if (fs.existsSync(uploadDir)) {
    for (const entry of fs.readdirSync(uploadDir, { withFileTypes: true })) {
      if (entry.isFile() && /^[A-Za-z0-9._-]+$/.test(entry.name)) insert.run(entry.name, familyId, null);
    }
  }
}

function backfill(
  db: DatabaseType, familyId: string, founder: FounderChoice, detached: DetachedAccount[], uploadDir: string,
): void {
  db.prepare('INSERT INTO families (id, name, created_by, created_at) VALUES (?, ?, ?, COALESCE(?, datetime(\'now\')))')
    .run(familyId, firstFamilyName(founder.name), founder.id, founder.created_at);

  db.exec('CREATE TEMP TABLE migrate_detached (id TEXT PRIMARY KEY)');
  const markDetached = db.prepare('INSERT INTO migrate_detached (id) VALUES (?)');
  for (const d of detached) markDetached.run(d.id);

  db.prepare(
    `INSERT INTO family_members (family_id, user_id, role, joined_at)
     SELECT ?, u.id,
            CASE WHEN u.role = 'admin' OR u.id = ? THEN 'admin' ELSE 'member' END,
            COALESCE(u.created_at, datetime('now'))
     FROM users u
     WHERE u.id NOT IN (SELECT id FROM migrate_detached)`
  ).run(familyId, founder.id);
  db.exec('DROP TABLE migrate_detached');

  db.prepare(
    'UPDATE users SET last_family_id = ? WHERE id IN (SELECT user_id FROM family_members WHERE family_id = ?)'
  ).run(familyId, familyId);
  db.prepare('UPDATE users SET is_server_admin = 1 WHERE id = ?').run(founder.id);

  for (const table of ADD_FAMILY_COLUMN) {
    db.prepare(`UPDATE ${table} SET family_id = ?`).run(familyId);
  }

  backfillUploads(db, familyId, uploadDir);
}

// ── Kiểm sau khi gán ─────────────────────────────────────────────────────────────────────────

type FkCounts = Map<string, number>;

function foreignKeyViolations(db: DatabaseType): FkCounts {
  const counts: FkCounts = new Map();
  const rows = db.prepare('PRAGMA foreign_key_check').all() as { table: string; parent: string }[];
  for (const r of rows) {
    const key = `${r.table} → ${r.parent}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function verify(
  db: DatabaseType,
  before: { counts: Map<string, number>; fk: FkCounts },
  familyId: string | null,
  detachedCount: number,
): void {
  const problems: string[] = [];

  for (const table of LEGACY_TABLES) {
    const [was, now] = [before.counts.get(table), count(db, table)];
    if (was !== now) problems.push(`bảng ${table}: ${was} dòng trước, ${now} dòng sau`);
  }

  for (const table of FAMILY_SCOPED_TABLES) {
    const wrong = (db.prepare(
      `SELECT COUNT(*) AS n FROM ${table} WHERE family_id IS NULL OR family_id IS NOT ?`
    ).get(familyId) as { n: number }).n;
    if (wrong) problems.push(`bảng ${table}: ${wrong} dòng không mang gia đình đầu tiên`);
  }

  const families = count(db, 'families');
  const users = count(db, 'users');
  if (families !== (users > 0 ? 1 : 0)) problems.push(`có ${families} gia đình với ${users} người dùng`);

  if (users > 0) {
    const members = count(db, 'family_members');
    if (members !== users - detachedCount) {
      problems.push(`${members} thành viên, mong đợi ${users - detachedCount} (${users} người dùng, ${detachedCount} bị tách)`);
    }
    const admins = (db.prepare(`SELECT COUNT(*) AS n FROM family_members WHERE role = 'admin'`).get() as { n: number }).n;
    if (admins < 1) problems.push('gia đình đầu tiên không có admin');
    const serverAdmins = (db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_server_admin = 1').get() as { n: number }).n;
    if (serverAdmins !== 1) problems.push(`có ${serverAdmins} quản trị máy chủ, mong đợi 1`);
    const looseEnds = (db.prepare(
      `SELECT COUNT(*) AS n FROM relationships r
       WHERE NOT EXISTS (SELECT 1 FROM family_members m WHERE m.family_id = r.family_id AND m.user_id = r.user_id)
          OR NOT EXISTS (SELECT 1 FROM family_members m WHERE m.family_id = r.family_id AND m.user_id = r.related_user_id)`
    ).get() as { n: number }).n;
    if (looseEnds) problems.push(`${looseEnds} quan hệ có đầu không phải thành viên`);
  }

  // Vi phạm khoá ngoại có sẵn từ trước không chặn migration; chỉ không được sinh thêm.
  for (const [key, now] of foreignKeyViolations(db)) {
    const was = before.fk.get(key) ?? 0;
    if (now > was) problems.push(`khoá ngoại ${key}: ${was} vi phạm trước, ${now} sau`);
  }

  if (problems.length) {
    throw new Error(`kiểm sau khi tách gia đình không đạt:\n  - ${problems.join('\n  - ')}`);
  }
}

// ── Điểm vào ─────────────────────────────────────────────────────────────────────────────────

export function migrateFamilies(db: DatabaseType, options: MigrateFamiliesOptions): MigrateFamiliesResult {
  const log = options.log ?? (m => console.log(m));
  const unchanged: MigrateFamiliesResult = { migrated: false, familyId: null, familyName: null, detached: [], backupPath: null };

  const version = db.pragma('user_version', { simple: true }) as number;
  if (version >= SCHEMA_VERSION_FAMILIES) return unchanged;
  if (version !== SCHEMA_VERSION_BEFORE) {
    throw new Error(`[migration] user_version = ${version}: phải chạy các migration cũ trước khi tách gia đình`);
  }
  if (tableExists(db, 'families')) {
    // Không thể xảy ra khi migration chạy trọn trong một transaction; gặp thì không đoán, dừng lại.
    throw new Error('[migration] DB đã có bảng families nhưng user_version chưa phải bản tách gia đình');
  }

  const founder = chooseFounder(db);
  const backupPath = founder ? createPreMigrationBackup(db, options.backupDir, log) : null;

  // PRAGMA foreign_keys không đổi được bên trong transaction, nên tắt trước và bật lại sau.
  const foreignKeysWere = db.pragma('foreign_keys', { simple: true }) as number;
  db.pragma('foreign_keys = OFF');
  try {
    const result = db.transaction((): MigrateFamiliesResult => {
      const before = {
        counts: new Map(LEGACY_TABLES.map(t => [t as string, count(db, t)])),
        fk: foreignKeyViolations(db),
      };

      if (!founder) {
        const strays = LEGACY_TABLES.filter(t => (before.counts.get(t) ?? 0) > 0);
        if (strays.length) throw new Error(`DB không có người dùng nhưng còn dữ liệu ở: ${strays.join(', ')}`);
        applyStructure(db, null);
        verify(db, before, null, 0);
        db.pragma(`user_version = ${SCHEMA_VERSION_FAMILIES}`);
        return { ...unchanged, migrated: true };
      }

      // Tính trên cấu trúc cũ, trước khi đổi bất cứ thứ gì
      const detached = detachedAccounts(db, [founder.id]);
      const familyId = uuidv4();
      applyStructure(db, familyId);
      backfill(db, familyId, founder, detached, options.uploadDir);
      verify(db, before, familyId, detached.length);
      db.pragma(`user_version = ${SCHEMA_VERSION_FAMILIES}`);
      return { migrated: true, familyId, familyName: firstFamilyName(founder.name), detached, backupPath };
    }).immediate();

    if (result.familyId) {
      const members = count(db, 'family_members');
      log(`[migration] Đã gom dữ liệu cũ vào gia đình "${result.familyName}" (${members} thành viên).`);
      if (founder?.promoted) {
        log(`[migration] CẢNH BÁO: DB cũ không có admin nào; "${founder.name}" (${founder.id}) được đặt làm admin gia đình và quản trị máy chủ.`);
      }
      if (result.detached.length) {
        log(
          `[migration] ${result.detached.length} tài khoản chưa nối vào cây nên không thuộc gia đình nào ` +
          '(tài khoản và nội dung đã đăng được giữ nguyên; mời lại bằng link mời để họ trở lại):\n' +
          result.detached.map(d => `  - ${d.name} (${d.id})`).join('\n')
        );
      }
    }
    return result;
  } finally {
    db.pragma(`foreign_keys = ${foreignKeysWere ? 'ON' : 'OFF'}`);
  }
}

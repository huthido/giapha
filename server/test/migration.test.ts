import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import Database, { Database as Db } from 'better-sqlite3';
import {
  migrateFamilies, PRE_MIGRATION_BACKUP_PREFIX, SCHEMA_VERSION_FAMILIES,
} from '../src/db/migrate-families';
import { familyGuardNames, FAMILY_SCOPED_TABLES, installFamilyGuards } from '../src/db/family-guards';
import { previewDetach } from '../src/scripts/xem-truoc-tach-gia-dinh';
import {
  buildLegacyDb, DETACHED_IDS, dumpDb, GARAGE_URL, LegacyDb, MEMBER_IDS, rowsWithout, UPLOAD_FILES,
} from './helpers/legacy';

/**
 * Migration "nhiều gia đình" chạy thẳng trên file DB kiểu cũ (chưa qua server): một gia đình duy
 * nhất chứa toàn bộ dữ liệu cũ, chạy lại không đổi gì, hỏng giữa chừng thì DB còn nguyên.
 */

const LEGACY_TABLES = [
  'users', 'family_nodes', 'relationships', 'relationship_requests', 'posts', 'reactions', 'comments',
  'conversations', 'conversation_members', 'messages', 'albums', 'photos', 'notifications', 'calls',
  'branches', 'events', 'tree_shares', 'invite_tokens',
];

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'giapha-thu-migration-'));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  // Windows chưa nhả file DB ngay sau khi đóng kết nối: thử lại vài lần trước khi coi là hỏng
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function open(legacy: LegacyDb): Db {
  const db = new Database(legacy.dbPath);
  db.pragma('foreign_keys = ON');
  return db;
}

const silent = { log: () => undefined };
function migrate(db: Db, legacy: LegacyDb, log: (m: string) => void = silent.log) {
  return migrateFamilies(db, { backupDir: legacy.backupDir, uploadDir: legacy.uploadDir, log });
}

const scalar = <T>(db: Db, sql: string, ...params: unknown[]): T =>
  (db.prepare(sql).get(...params) as { v: T }).v;

function backups(legacy: LegacyDb): string[] {
  if (!fs.existsSync(legacy.backupDir)) return [];
  return fs.readdirSync(legacy.backupDir).filter(f => f.startsWith(PRE_MIGRATION_BACKUP_PREFIX)).sort();
}

describe('migration: DB kiểu cũ có dữ liệu', () => {
  const legacy = buildLegacyDb(tempDir());
  const db = open(legacy);
  after(() => db.close());

  const before = Object.fromEntries(LEGACY_TABLES.map(t => [t, rowsWithout(db, t)]));
  const logs: string[] = [];
  const result = migrate(db, legacy, m => logs.push(m));
  const familyId = result.familyId as string;

  test('tạo đúng một gia đình, mang tên admin tạo sớm nhất', () => {
    assert.equal(result.migrated, true);
    const families = db.prepare('SELECT * FROM families').all() as { id: string; name: string; created_by: string }[];
    assert.equal(families.length, 1);
    assert.equal(families[0].id, familyId);
    assert.equal(families[0].name, 'Gia đình Ông Cả');
    assert.equal(families[0].created_by, 'admin1');
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION_FAMILIES);
  });

  test('không bảng cũ nào mất hay đổi dòng: chỉ thêm cột gia đình', () => {
    const added: Record<string, string[]> = { users: ['is_server_admin', 'last_family_id'] };
    for (const table of LEGACY_TABLES) {
      const omit = added[table] ?? ['family_id'];
      assert.deepEqual(rowsWithout(db, table, omit), before[table], `bảng ${table} bị đổi nội dung`);
    }
  });

  test('mọi nội dung cũ mang gia đình đầu tiên, kể cả nội dung của người bị tách', () => {
    for (const table of FAMILY_SCOPED_TABLES) {
      const total = scalar<number>(db, `SELECT COUNT(*) AS v FROM ${table}`);
      const inFamily = scalar<number>(db, `SELECT COUNT(*) AS v FROM ${table} WHERE family_id = ?`, familyId);
      assert.ok(total > 0, `fixture phải có dòng ở bảng ${table}`);
      assert.equal(inFamily, total, `bảng ${table} còn dòng không thuộc gia đình đầu tiên`);
    }
    assert.equal(scalar(db, `SELECT family_id AS v FROM posts WHERE id = 'p2'`), familyId);
  });

  test('thành viên = mọi người trừ tài khoản chưa nối cây; vai trò chép từ vai trò cũ', () => {
    const members = db.prepare('SELECT user_id, role FROM family_members WHERE family_id = ? ORDER BY user_id')
      .all(familyId) as { user_id: string; role: string }[];
    assert.deepEqual(members.map(m => m.user_id), [...MEMBER_IDS].sort());
    assert.deepEqual(members.filter(m => m.role === 'admin').map(m => m.user_id), ['admin1', 'admin2']);
    assert.deepEqual(result.detached.map(d => d.id).sort(), [...DETACHED_IDS].sort());
  });

  test('người bị tách còn nguyên tài khoản, không thuộc gia đình nào', () => {
    for (const id of DETACHED_IDS) {
      const user = db.prepare('SELECT id, last_family_id, is_server_admin FROM users WHERE id = ?').get(id);
      assert.deepEqual(user, { id, last_family_id: null, is_server_admin: 0 });
      assert.equal(scalar(db, 'SELECT COUNT(*) AS v FROM family_members WHERE user_id = ?', id), 0);
    }
    assert.ok(logs.some(l => l.includes('Người Lạ Có Bài') && l.includes('Người Lạ Trống')), 'log phải nêu tên người bị tách');
  });

  test('quản trị máy chủ là đúng một người: admin tạo sớm nhất', () => {
    const admins = db.prepare('SELECT id FROM users WHERE is_server_admin = 1').all();
    assert.deepEqual(admins, [{ id: 'admin1' }]);
    assert.equal(scalar(db, `SELECT last_family_id AS v FROM users WHERE id = 'con'`), familyId);
  });

  test('có bản sao DB kiểu cũ, đủ dữ liệu, tạo trước khi đổi', () => {
    const files = backups(legacy);
    assert.equal(files.length, 1);
    assert.equal(result.backupPath, path.join(legacy.backupDir, files[0]));
    const copy = new Database(result.backupPath as string, { readonly: true });
    try {
      assert.equal(copy.pragma('user_version', { simple: true }), 1);
      assert.equal(copy.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'families'`).get(), undefined);
      for (const table of LEGACY_TABLES) assert.deepEqual(rowsWithout(copy, table), before[table], `bản sao: ${table}`);
    } finally {
      copy.close();
    }
  });

  test('khoá ngoại được bật lại và không có vi phạm', () => {
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
  });

  test('ràng buộc UNIQUE mới tính theo gia đình', () => {
    db.prepare(`INSERT INTO families (id, name) VALUES ('g-unique', 'Gia đình thứ hai')`).run();
    // Cùng một người có node ở hai gia đình: trước đây user_id là UNIQUE
    db.prepare(`INSERT INTO family_nodes (id, family_id, user_id) VALUES ('n2_con', 'g-unique', 'con')`).run();
    assert.throws(
      () => db.prepare(`INSERT INTO family_nodes (id, family_id, user_id) VALUES ('n3_con', 'g-unique', 'con')`).run(),
      /UNIQUE/,
    );
    db.prepare(`INSERT INTO relationships (id, family_id, user_id, related_user_id, relation_type) VALUES ('r1b', 'g-unique', 'admin1', 'con', 'con')`).run();
    assert.throws(
      () => db.prepare(`INSERT INTO relationships (id, family_id, user_id, related_user_id, relation_type) VALUES ('r1c', ?, 'admin1', 'con', 'con')`).run(familyId),
      /UNIQUE/,
    );
    // Xoá gia đình thứ hai kéo theo dữ liệu của nó, không đụng gia đình đầu tiên
    db.prepare(`DELETE FROM families WHERE id = 'g-unique'`).run();
    assert.equal(scalar(db, `SELECT COUNT(*) AS v FROM family_nodes WHERE family_id = 'g-unique'`), 0);
    assert.equal(scalar(db, `SELECT COUNT(*) AS v FROM relationships WHERE family_id = 'g-unique'`), 0);
    assert.equal(scalar(db, 'SELECT COUNT(*) AS v FROM relationships WHERE family_id = ?', familyId), before.relationships.length);
  });

  test('file tải lên: file cũ thuộc gia đình đầu tiên, ảnh đại diện ghi thêm chủ', () => {
    const uploads = db.prepare('SELECT filename, family_id, owner_user_id FROM uploads ORDER BY filename').all() as
      { filename: string; family_id: string; owner_user_id: string | null }[];
    assert.deepEqual(uploads.map(u => u.filename), [...UPLOAD_FILES].sort());
    assert.ok(uploads.every(u => u.family_id === familyId));
    const owners = Object.fromEntries(uploads.filter(u => u.owner_user_id).map(u => [u.filename, u.owner_user_id]));
    assert.deepEqual(owners, { 'av_admin.webp': 'admin1', 'av_la1.webp': 'la1', 'cover_con.webp': 'con' });
    assert.ok(!JSON.stringify(uploads).includes(path.basename(GARAGE_URL)), 'ảnh trên Garage không nằm trong bảng uploads');
  });
});

describe('migration: chạy lại', () => {
  test('lần hai không đổi một dòng nào và không tạo thêm bản sao', () => {
    const legacy = buildLegacyDb(tempDir());
    const db = open(legacy);
    try {
      migrate(db, legacy);
      installFamilyGuards(db);
      const afterFirst = dumpDb(db);
      const filesAfterFirst = backups(legacy);

      const second = migrate(db, legacy);
      installFamilyGuards(db);
      assert.equal(second.migrated, false);
      assert.deepEqual(dumpDb(db), afterFirst);
      assert.deepEqual(backups(legacy), filesAfterFirst);
      assert.equal(scalar(db, 'SELECT COUNT(*) AS v FROM families'), 1);
    } finally {
      db.close();
    }
  });

  test('mở lại file DB rồi chạy lần nữa cũng không đổi gì', () => {
    const legacy = buildLegacyDb(tempDir());
    let db = open(legacy);
    migrate(db, legacy);
    installFamilyGuards(db);
    const afterFirst = dumpDb(db);
    db.close();

    db = open(legacy);
    try {
      assert.equal(migrate(db, legacy).migrated, false);
      installFamilyGuards(db);
      assert.deepEqual(dumpDb(db), afterFirst);
    } finally {
      db.close();
    }
  });
});

describe('migration: các trường hợp biên', () => {
  test('DB trống: có cấu trúc mới, không sinh gia đình nào, không cần bản sao', () => {
    const legacy = buildLegacyDb(tempDir(), { empty: true });
    const db = open(legacy);
    try {
      const result = migrate(db, legacy);
      installFamilyGuards(db);
      assert.equal(result.migrated, true);
      assert.equal(result.familyId, null);
      assert.equal(scalar(db, 'SELECT COUNT(*) AS v FROM families'), 0);
      assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION_FAMILIES);
      assert.deepEqual(backups(legacy), []);
      assert.equal(migrate(db, legacy).migrated, false);
    } finally {
      db.close();
    }
  });

  test('DB trống và DB có dữ liệu ra cùng một cấu trúc', () => {
    const shape = (options: { empty?: boolean }) => {
      const legacy = buildLegacyDb(tempDir(), options);
      const db = open(legacy);
      try {
        migrate(db, legacy);
        installFamilyGuards(db);
        return db.prepare(
          `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
        ).all();
      } finally {
        db.close();
      }
    };
    assert.deepEqual(shape({ empty: true }), shape({}));
  });

  test('DB cũ không có admin: tài khoản có đăng nhập lâu nhất thành admin gia đình', () => {
    const legacy = buildLegacyDb(tempDir(), { noAdmin: true });
    const db = open(legacy);
    try {
      const logs: string[] = [];
      const result = migrate(db, legacy, m => logs.push(m));
      const admins = db.prepare(`SELECT user_id FROM family_members WHERE role = 'admin'`).all();
      assert.deepEqual(admins, [{ user_id: 'admin1' }]);
      assert.deepEqual(db.prepare('SELECT id FROM users WHERE is_server_admin = 1').all(), [{ id: 'admin1' }]);
      // admin2 nay là tài khoản thường không có quan hệ nào nên cũng bị tách
      assert.deepEqual(result.detached.map(d => d.id).sort(), ['admin2', ...DETACHED_IDS].sort());
      assert.ok(logs.some(l => l.includes('CẢNH BÁO')), 'phải cảnh báo khi tự chọn admin');
    } finally {
      db.close();
    }
  });

  test('user_version lạ (chưa chạy migration cũ): từ chối, không đổi gì', () => {
    const legacy = buildLegacyDb(tempDir());
    const db = open(legacy);
    try {
      db.pragma('user_version = 0');
      const snapshot = dumpDb(db);
      assert.throws(() => migrate(db, legacy), /user_version = 0/);
      assert.deepEqual(dumpDb(db), snapshot);
      assert.deepEqual(backups(legacy), []);
    } finally {
      db.close();
    }
  });
});

describe('migration: hỏng giữa chừng thì DB còn nguyên', () => {
  test('không tạo được bản sao → không migrate', () => {
    const legacy = buildLegacyDb(tempDir());
    // Chỗ lẽ ra là thư mục sao lưu lại là một file: không tạo được thư mục
    fs.writeFileSync(legacy.backupDir, 'khong phai thu muc');
    const db = open(legacy);
    try {
      const snapshot = dumpDb(db);
      assert.throws(() => migrate(db, legacy));
      assert.deepEqual(dumpDb(db), snapshot);
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    } finally {
      db.close();
    }
  });

  test('bảng cũ có cột lạ → dừng, hoàn tác toàn bộ, bật lại khoá ngoại', () => {
    const legacy = buildLegacyDb(tempDir());
    const db = open(legacy);
    try {
      // relationships được dựng lại ở giữa migration: lúc này families và các cột mới đã được tạo
      db.exec('ALTER TABLE relationships ADD COLUMN ghi_chu TEXT');
      const snapshot = dumpDb(db);
      assert.throws(() => migrate(db, legacy), /relationships không đúng hình dạng/);
      assert.deepEqual(dumpDb(db), snapshot);
      assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'families'`).get(), undefined);
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
      assert.equal(db.pragma('user_version', { simple: true }), 1);
      // Bản sao vẫn được tạo trước khi thử migrate
      assert.equal(backups(legacy).length, 1);
    } finally {
      db.close();
    }
  });

  test('bước kiểm sau khi gán không đạt → hoàn tác toàn bộ', () => {
    const legacy = buildLegacyDb(tempDir());
    const db = open(legacy);
    try {
      // Quan hệ trỏ tới người không tồn tại: sau migration là quan hệ có đầu không phải thành viên
      db.pragma('foreign_keys = OFF');
      db.prepare(`INSERT INTO relationships (id, user_id, related_user_id, relation_type) VALUES ('r-ma', 'admin1', 'khong-ton-tai', 'con')`).run();
      db.pragma('foreign_keys = ON');
      const snapshot = dumpDb(db);
      assert.throws(() => migrate(db, legacy), /quan hệ có đầu không phải thành viên/);
      assert.deepEqual(dumpDb(db), snapshot);
    } finally {
      db.close();
    }
  });

  test('chỉ giữ vài bản sao mới nhất khi migration hỏng nhiều lần', () => {
    const legacy = buildLegacyDb(tempDir());
    const db = open(legacy);
    try {
      db.exec('ALTER TABLE relationships ADD COLUMN ghi_chu TEXT');
      for (let i = 0; i < 7; i++) {
        assert.throws(() => migrate(db, legacy));
      }
      assert.equal(backups(legacy).length, 5);
    } finally {
      db.close();
    }
  });
});

describe('migration: bản sao trước khi đổi', () => {
  test('bản dở dang của lần chạy trước bị dọn, chỉ còn bản đã kiểm', () => {
    const legacy = buildLegacyDb(tempDir());
    fs.mkdirSync(legacy.backupDir, { recursive: true });
    const stalePartial = path.join(legacy.backupDir, `${PRE_MIGRATION_BACKUP_PREFIX}2020-01-01T00-00-00-000Z.db.dang-ghi`);
    fs.writeFileSync(stalePartial, 'do dang');
    const db = open(legacy);
    try {
      assert.equal(migrate(db, legacy).migrated, true);
      assert.equal(fs.existsSync(stalePartial), false);
      const files = fs.readdirSync(legacy.backupDir);
      assert.equal(files.length, 1);
      assert.match(files[0], /^giapha-truoc-nhieu-gia-dinh-.*\.db$/);
    } finally {
      db.close();
    }
  });

  test('không xoá được bản sao cũ thì vẫn migrate, chỉ ghi lại', () => {
    const legacy = buildLegacyDb(tempDir());
    fs.mkdirSync(legacy.backupDir, { recursive: true });
    // "Bản sao cũ" là thư mục: unlink không xoá được trên mọi hệ điều hành
    for (let i = 1; i <= 5; i++) {
      fs.mkdirSync(path.join(legacy.backupDir, `${PRE_MIGRATION_BACKUP_PREFIX}2020-01-0${i}T00-00-00-000Z.db`));
    }
    const db = open(legacy);
    try {
      const logs: string[] = [];
      const result = migrate(db, legacy, m => logs.push(m));
      assert.equal(result.migrated, true);
      assert.ok(fs.existsSync(result.backupPath as string));
      assert.ok(logs.some(l => l.includes('Không xoá được bản sao cũ') && l.includes('2020-01-01')), logs.join('\n'));
    } finally {
      db.close();
    }
  });
});

describe('trigger chặn ghi xuyên gia đình', () => {
  const legacy = buildLegacyDb(tempDir());
  const db = open(legacy);
  after(() => db.close());
  const familyId = migrate(db, legacy).familyId as string;
  installFamilyGuards(db);

  // Gia đình thứ hai với một người riêng, một bài viết, một nhánh, một node
  db.prepare(`INSERT INTO users (id, name, email, password) VALUES ('g1', 'Người Nhà B', 'g1@example.test', 'x')`).run();
  db.prepare(`INSERT INTO families (id, name, created_by) VALUES ('fam-b', 'Gia đình B', 'g1')`).run();
  db.prepare(`INSERT INTO family_members (family_id, user_id, role) VALUES ('fam-b', 'g1', 'admin')`).run();
  db.prepare(`INSERT INTO family_nodes (id, family_id, user_id) VALUES ('nb_g1', 'fam-b', 'g1')`).run();
  db.prepare(`INSERT INTO posts (id, family_id, author_id, content) VALUES ('pb', 'fam-b', 'g1', 'Bài nhà B')`).run();
  db.prepare(`INSERT INTO branches (id, family_id, name, root_user_id, created_by) VALUES ('bb', 'fam-b', 'Nhánh B', 'g1', 'g1')`).run();

  const blocked = (name: string, sql: string, ...params: unknown[]) => {
    test(`chặn: ${name}`, () => {
      const snapshot = dumpDb(db);
      assert.throws(() => db.prepare(sql).run(...params), /family_guard/);
      assert.deepEqual(dumpDb(db), snapshot);
    });
  };

  test('cài đủ trigger, cài lại không sinh thêm hay bỏ sót', () => {
    const installed = () => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all() as { name: string }[]).map(t => t.name);
    const expected = familyGuardNames().sort();
    assert.deepEqual(installed(), expected);
    db.exec('CREATE TRIGGER guard_cu_da_bo BEFORE INSERT ON posts BEGIN SELECT 1; END');
    installFamilyGuards(db);
    assert.deepEqual(installed(), expected);
  });

  test('ghi hợp lệ trong từng gia đình vẫn được', () => {
    db.prepare(`INSERT INTO posts (id, family_id, author_id, content) VALUES ('p-ok', ?, 'admin1', 'ok')`).run(familyId);
    db.prepare(`INSERT INTO comments (id, post_id, author_id, content) VALUES ('c-ok', 'p1', 'vo', 'ok')`).run();
    db.prepare(`INSERT INTO comments (id, post_id, author_id, content) VALUES ('c-ok-b', 'pb', 'g1', 'ok')`).run();
    db.prepare(`INSERT INTO messages (id, conversation_id, sender_id, content) VALUES ('m-ok', 'v1', 'con', 'ok')`).run();
    db.prepare(`INSERT INTO relationship_requests (id, family_id, from_user_id, to_user_id, relation_type) VALUES ('q-ok', ?, 'admin2', 'con', 'cháu')`).run(familyId);
    db.prepare(`INSERT INTO tree_shares (id, family_id, token, created_by, branch_id, scope) VALUES ('s-ok', ?, 'tok-ok', 'admin1', 'b1', 'branch')`).run(familyId);
    db.prepare(`UPDATE posts SET content = 'sửa' WHERE id = 'p-ok'`).run();
    db.prepare(`UPDATE family_nodes SET pos_x = 5 WHERE id = 'n_con'`).run();
  });

  test('dòng cũ trỏ tới người đã bị tách vẫn sửa được khi không đổi người', () => {
    // Route thường SET đủ mọi cột, kể cả cột người, với đúng giá trị cũ
    db.prepare(`UPDATE events SET title = 'Đổi tên', user_id = 'la1', created_by = 'admin1' WHERE id = 'e4'`).run();
    db.prepare(`UPDATE branches SET name = 'Đổi tên', root_user_id = 'la1', created_by = 'la1' WHERE id = 'b2'`).run();
    db.prepare(`UPDATE posts SET content = 'Đổi nội dung', author_id = 'la1' WHERE id = 'p2'`).run();
    db.prepare(`UPDATE albums SET title = 'Đổi tên', owner_id = 'la1' WHERE id = 'a2'`).run();
    db.prepare(`UPDATE family_nodes SET generation = 3, parent_node_id = parent_node_id, spouse_node_id = spouse_node_id WHERE id = 'n_node_con'`).run();
    db.prepare(`UPDATE tree_shares SET title = 'Đổi tên', branch_id = 'b1' WHERE id = 's1'`).run();
    assert.equal(scalar(db, `SELECT title AS v FROM events WHERE id = 'e4'`), 'Đổi tên');
  });

  blocked('đổi nhánh của link chia sẻ sang nhánh của gia đình khác', `UPDATE tree_shares SET branch_id = 'bb' WHERE id = 's1'`);
  blocked('đổi người của sự kiện cũ sang một người ngoài khác', `UPDATE events SET user_id = 'la2' WHERE id = 'e4'`);

  for (const table of ['posts', 'albums', 'events', 'conversations', 'branches', 'invite_tokens', 'tree_shares', 'notifications']) {
    blocked(`đổi family_id của ${table}`, `UPDATE ${table} SET family_id = 'fam-b'`);
  }
  blocked('đổi family_id của quan hệ', `UPDATE relationships SET family_id = 'fam-b' WHERE id = 'r1'`);
  blocked('đổi family_id của node', `UPDATE family_nodes SET family_id = 'fam-b' WHERE id = 'n_con'`);
  blocked('xoá trắng family_id', `UPDATE posts SET family_id = NULL WHERE id = 'p1'`);

  blocked('bài viết không có gia đình', `INSERT INTO posts (id, author_id, content) VALUES ('p-x', 'admin1', 'x')`);
  blocked('bài viết của người ngoài gia đình', `INSERT INTO posts (id, family_id, author_id, content) VALUES ('p-x', ?, 'g1', 'x')`, familyId);
  blocked('bài viết của người đã bị tách', `INSERT INTO posts (id, family_id, author_id, content) VALUES ('p-x', ?, 'la1', 'x')`, familyId);
  blocked('đổi tác giả bài viết sang người ngoài', `UPDATE posts SET author_id = 'g1' WHERE id = 'p1'`);
  blocked('bình luận vào bài của gia đình khác', `INSERT INTO comments (id, post_id, author_id, content) VALUES ('c-x', 'p1', 'g1', 'x')`);
  blocked('bình luận của nhà A vào bài nhà B', `INSERT INTO comments (id, post_id, author_id, content) VALUES ('c-x', 'pb', 'admin1', 'x')`);
  blocked('cảm xúc vào bài của gia đình khác', `INSERT INTO reactions (id, post_id, user_id, type) VALUES ('x-x', 'p1', 'g1', 'like')`);
  blocked('album của người ngoài', `INSERT INTO albums (id, family_id, title, owner_id) VALUES ('a-x', ?, 'x', 'g1')`, familyId);
  blocked('ảnh vào album của gia đình khác', `INSERT INTO photos (id, album_id, uploader_id, url) VALUES ('h-x', 'a1', 'g1', '/uploads/x.webp')`);
  blocked('sự kiện của người ngoài', `INSERT INTO events (id, family_id, title, date, created_by) VALUES ('e-x', ?, 'x', '2026-01-01', 'g1')`, familyId);
  blocked('sự kiện gắn người của gia đình khác', `INSERT INTO events (id, family_id, title, date, type, user_id, created_by) VALUES ('e-x', ?, 'x', '2026-01-01', 'personal', 'g1', 'admin1')`, familyId);
  blocked('đổi người của sự kiện sang gia đình khác', `UPDATE events SET user_id = 'g1' WHERE id = 'e2'`);
  blocked('nhánh gốc là người của gia đình khác', `INSERT INTO branches (id, family_id, name, root_user_id, created_by) VALUES ('b-x', ?, 'x', 'g1', 'admin1')`, familyId);
  blocked('đổi gốc nhánh sang người của gia đình khác', `UPDATE branches SET root_user_id = 'g1' WHERE id = 'b1'`);
  blocked('link chia sẻ gắn nhánh của gia đình khác', `INSERT INTO tree_shares (id, family_id, token, created_by, branch_id, scope) VALUES ('s-x', 'fam-b', 'tok-x', 'g1', 'b1', 'branch')`);
  blocked('link chia sẻ của người ngoài', `INSERT INTO tree_shares (id, family_id, token, created_by, scope) VALUES ('s-x', ?, 'tok-x', 'g1', 'all')`, familyId);
  blocked('lời mời của người ngoài', `INSERT INTO invite_tokens (id, family_id, token, created_by, expires_at) VALUES ('i-x', ?, 'tok-x', 'g1', '2099-01-01')`, familyId);
  blocked('thông báo cho người ngoài gia đình', `INSERT INTO notifications (id, family_id, user_id, type, title, body) VALUES ('t-x', ?, 'g1', 'post', 'x', 'x')`, familyId);
  blocked('thông báo không có gia đình', `INSERT INTO notifications (id, user_id, type, title, body) VALUES ('t-x', 'admin1', 'post', 'x', 'x')`);
  blocked('quan hệ nối hai gia đình', `INSERT INTO relationships (id, family_id, user_id, related_user_id, relation_type) VALUES ('r-x', ?, 'admin1', 'g1', 'con')`, familyId);
  blocked('quan hệ nối hai gia đình (chiều ngược)', `INSERT INTO relationships (id, family_id, user_id, related_user_id, relation_type) VALUES ('r-x', 'fam-b', 'admin1', 'g1', 'con')`);
  blocked('yêu cầu quan hệ tới người của gia đình khác', `INSERT INTO relationship_requests (id, family_id, from_user_id, to_user_id, relation_type) VALUES ('q-x', ?, 'admin1', 'g1', 'con')`, familyId);
  blocked('yêu cầu quan hệ từ người đã bị tách', `INSERT INTO relationship_requests (id, family_id, from_user_id, to_user_id, relation_type) VALUES ('q-x', ?, 'la2', 'admin1', 'con')`, familyId);
  blocked('node của người ngoài gia đình', `INSERT INTO family_nodes (id, family_id, user_id) VALUES ('n-x', ?, 'g1')`, familyId);
  blocked('node gắn cha ở gia đình khác', `UPDATE family_nodes SET parent_node_id = 'n_admin1' WHERE id = 'nb_g1'`);
  blocked('node gắn vợ-chồng ở gia đình khác', `UPDATE family_nodes SET spouse_node_id = 'nb_g1' WHERE id = 'n_con'`);
  blocked('hội thoại của người ngoài', `INSERT INTO conversations (id, family_id, type, created_by) VALUES ('v-x', ?, 'direct', 'g1')`, familyId);
  blocked('thêm người của gia đình khác vào hội thoại', `INSERT INTO conversation_members (conversation_id, user_id) VALUES ('v1', 'g1')`);
  blocked('tin nhắn của người ngoài gia đình', `INSERT INTO messages (id, conversation_id, sender_id, content) VALUES ('m-x', 'v1', 'g1', 'x')`);
  blocked('tin nhắn của người không ở trong hội thoại', `INSERT INTO messages (id, conversation_id, sender_id, content) VALUES ('m-x', 'v1', 'admin2', 'x')`);
  blocked('tin nhắn của người đã bị tách vào hội thoại cũ của họ', `INSERT INTO messages (id, conversation_id, sender_id, content) VALUES ('m-x', 'v2', 'la1', 'x')`);

  test('INSERT OR IGNORE / OR REPLACE không lách được trigger', () => {
    const attempts = [
      `INSERT OR IGNORE INTO reactions (id, post_id, user_id, type) VALUES ('x-lach', 'p1', 'g1', 'like')`,
      `INSERT OR REPLACE INTO reactions (id, post_id, user_id, type) VALUES ('x-lach', 'p1', 'g1', 'like')`,
      `INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES ('v1', 'g1')`,
      `INSERT OR IGNORE INTO family_members (family_id, user_id) VALUES ('khong-co', 'g1')`,
    ];
    for (const sql of attempts.slice(0, 3)) {
      try { db.prepare(sql).run(); } catch (err) { assert.match(String(err), /family_guard/); }
    }
    assert.equal(scalar(db, `SELECT COUNT(*) AS v FROM reactions WHERE user_id = 'g1' AND post_id = 'p1'`), 0);
    assert.equal(scalar(db, `SELECT COUNT(*) AS v FROM conversation_members WHERE user_id = 'g1' AND conversation_id = 'v1'`), 0);
    // Khoá ngoại: không thể là thành viên của một gia đình không tồn tại
    assert.throws(() => db.prepare(attempts[3]).run(), /FOREIGN KEY/);
  });
});

describe('script xem trước', () => {
  const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

  test('nêu đúng những tài khoản migration sẽ tách, và không sửa file DB', () => {
    const legacy = buildLegacyDb(tempDir());
    // Đóng hẳn WAL để so sánh nội dung file trước / sau
    const closing = new Database(legacy.dbPath);
    closing.pragma('wal_checkpoint(TRUNCATE)');
    closing.close();
    const hashBefore = sha(legacy.dbPath);

    const preview = previewDetach(legacy.dbPath);
    assert.equal(sha(legacy.dbPath), hashBefore);
    assert.equal(preview.alreadyMigrated, false);
    assert.equal(preview.familyName, 'Gia đình Ông Cả');
    assert.equal(preview.users, MEMBER_IDS.length + DETACHED_IDS.length);
    assert.equal(preview.members, MEMBER_IDS.length);

    const db = open(legacy);
    try {
      const result = migrate(db, legacy);
      assert.deepEqual(preview.detached, result.detached);
      assert.equal(preview.familyName, result.familyName);
    } finally {
      db.close();
    }
    assert.equal(previewDetach(legacy.dbPath).alreadyMigrated, true);
  });

  test('DB trống: không có gia đình nào được tạo', () => {
    const legacy = buildLegacyDb(tempDir(), { empty: true });
    const preview = previewDetach(legacy.dbPath);
    assert.equal(preview.familyName, null);
    assert.deepEqual(preview.detached, []);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import Database, { Database as Db } from 'better-sqlite3';

/**
 * Dựng một DB KIỂU CŨ (trước khi có nhiều gia đình, user_version = 1) từ fixtures/legacy-schema.sql,
 * có đủ các tình huống mà migration phải xử lý đúng.
 */

const LEGACY_SCHEMA = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy-schema.sql'), 'utf-8');

/** Tài khoản chưa nối vào cây: sau migration còn tài khoản nhưng không thuộc gia đình nào. */
export const DETACHED_IDS = ['la1', 'la2'];

/** Mọi tài khoản còn lại: thành viên của gia đình đầu tiên. Ghi chú = lý do được giữ. */
export const MEMBER_IDS = [
  'admin1',     // admin tạo sớm nhất → đứng tên gia đình, quản trị máy chủ
  'admin2',     // admin, không có quan hệ nào: admin không bao giờ bị tách
  'con',        // có quan hệ với admin1
  'vo',         // có quan hệ với admin1
  'managed1',   // hồ sơ được quản lý, có quan hệ
  'hoso_le',    // hồ sơ được quản lý, KHÔNG có quan hệ: vẫn thuộc gia đình nơi nó được tạo
  'oauth',      // đăng nhập Google, có quan hệ với con
  'nguoitao',   // không có quan hệ nhưng đang quản lý một hồ sơ
  'hoso_nt',    // hồ sơ do nguoitao tạo
  'da_nhan',    // hồ sơ được tạo hộ, đã có đăng nhập riêng, chưa có quan hệ
  'node_con',   // không có dòng quan hệ nhưng node gắn cha là node của admin1
  'node_dich',  // không có dòng quan hệ nhưng node của node_con gắn vợ-chồng vào node này
];

export const GARAGE_URL = 'https://cdn.example.test/giapha/garage-anh.webp';

/** File có trong thư mục uploads/ của DB kiểu cũ. */
export const UPLOAD_FILES = ['av_admin.webp', 'av_la1.webp', 'cover_con.webp', 'p1.webp', 'm1.tmp', 'ph1.webp', 'orphan.webp'];

export interface LegacyDb { dir: string; dbPath: string; uploadDir: string; backupDir: string }

interface SeedOptions {
  /** Bỏ hết vai trò admin (DB cũ không có admin nào). */
  noAdmin?: boolean;
  /** Chỉ tạo cấu trúc, không có dòng nào. */
  empty?: boolean;
}

export function buildLegacyDb(dir: string, options: SeedOptions = {}): LegacyDb {
  const dataDir = path.join(dir, 'data');
  const uploadDir = path.join(dir, 'uploads');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  const dbPath = path.join(dataDir, 'giapha.db');
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(LEGACY_SCHEMA);
    db.pragma('user_version = 1');
    if (!options.empty) {
      seed(db, options);
      for (const name of UPLOAD_FILES) fs.writeFileSync(path.join(uploadDir, name), `noi dung ${name}`);
      // Thư mục con trong uploads/ không phải file tải lên: migration phải bỏ qua
      fs.mkdirSync(path.join(uploadDir, 'thu-muc-con'), { recursive: true });
    }
  } finally {
    db.close();
  }
  return { dir, dbPath, uploadDir, backupDir: path.join(dataDir, 'backups') };
}

function seed(db: Db, options: SeedOptions): void {
  const user = db.prepare(
    `INSERT INTO users (id, name, email, password, role, avatar, cover_photo, created_at, google_id, facebook_id, managed_by, token_version)
     VALUES (@id, @name, @email, @password, @role, @avatar, @cover, @created, @google, @facebook, @managedBy, @tv)`
  );
  const node = db.prepare(
    'INSERT INTO family_nodes (id, user_id, parent_node_id, spouse_node_id, generation, pos_x, pos_y) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  let day = 0;
  const addUser = (id: string, name: string, extra: Partial<{
    email: string; password: string; role: string; avatar: string; cover: string;
    google: string; facebook: string; managedBy: string; tv: number;
  }> = {}) => {
    day += 1;
    user.run({
      id, name,
      email: extra.email ?? `${id}@example.test`,
      password: extra.password ?? `$2a$10$bam-gia-cua-${id}`,
      role: options.noAdmin ? 'member' : (extra.role ?? 'member'),
      avatar: extra.avatar ?? null,
      cover: extra.cover ?? null,
      created: `2024-01-${String(day).padStart(2, '0')} 08:00:00`,
      google: extra.google ?? null,
      facebook: extra.facebook ?? null,
      managedBy: extra.managedBy ?? null,
      tv: extra.tv ?? 0,
    });
  };

  addUser('admin1', 'Ông Cả', { role: 'admin', avatar: '/uploads/av_admin.webp', tv: 3 });
  addUser('admin2', 'Bà Hai', { role: 'admin' });
  addUser('con', 'Anh Con', { cover: '/uploads/cover_con.webp' });
  addUser('vo', 'Bà Cả', { avatar: GARAGE_URL });
  addUser('managed1', 'Bé Út', { email: 'managed_managed1@family.internal', password: '', managedBy: 'admin1' });
  addUser('hoso_le', 'Cụ Tổ', { email: 'managed_hoso_le@family.internal', password: '', managedBy: 'con' });
  addUser('oauth', 'Chị Google', { password: '', google: 'google-123' });
  addUser('nguoitao', 'Chú Tạo Hồ Sơ');
  addUser('hoso_nt', 'Cháu Của Chú', { email: 'MANAGED_hoso_nt@Family.Internal', password: '', managedBy: 'nguoitao' });
  addUser('da_nhan', 'Cô Đã Nhận Hồ Sơ', { managedBy: 'admin1' });
  addUser('node_con', 'Em Gắn Node');
  addUser('node_dich', 'Dâu Gắn Node');
  addUser('la1', 'Người Lạ Có Bài', { avatar: '/uploads/av_la1.webp' });
  addUser('la2', 'Người Lạ Trống', { password: '', facebook: 'facebook-456' });

  for (const id of [...MEMBER_IDS, ...DETACHED_IDS]) {
    const parent = id === 'node_con' ? 'n_admin1' : null;
    const spouse = id === 'node_con' ? 'n_node_dich' : null;
    node.run(`n_${id}`, id, parent, spouse, id === 'admin1' ? 0 : 1, day, 0);
  }

  const rel = db.prepare('INSERT INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)');
  rel.run('r1', 'admin1', 'con', 'con');
  rel.run('r2', 'con', 'admin1', 'bố');
  rel.run('r3', 'admin1', 'vo', 'vợ');
  rel.run('r4', 'vo', 'admin1', 'chồng');
  rel.run('r5', 'admin1', 'managed1', 'con');
  rel.run('r6', 'managed1', 'admin1', 'bố');
  rel.run('r7', 'con', 'oauth', 'vợ');
  rel.run('r8', 'oauth', 'con', 'chồng');

  const req = db.prepare(
    `INSERT INTO relationship_requests (id, from_user_id, to_user_id, relation_type, message, status, reverse_type, replaces_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  req.run('q1', 'la1', 'admin1', 'bố', 'Cháu là con bác', 'pending', 'con', null);
  req.run('q2', 'con', 'vo', 'mẹ', null, 'accepted', 'con', null);
  req.run('q3', 'vo', 'con', 'con', null, 'pending', 'mẹ', 'cháu');

  const post = db.prepare('INSERT INTO posts (id, author_id, content, media) VALUES (?, ?, ?, ?)');
  post.run('p1', 'admin1', 'Bài của ông Cả', JSON.stringify(['/uploads/p1.webp', GARAGE_URL]));
  post.run('p2', 'la1', 'Bài của người lạ', '[]');
  post.run('p3', 'con', null, JSON.stringify([{ type: 'video', url: 'https://youtu.be/abc' }]));

  const comment = db.prepare('INSERT INTO comments (id, post_id, author_id, content) VALUES (?, ?, ?, ?)');
  comment.run('c1', 'p1', 'con', 'Bình luận của con');
  comment.run('c2', 'p1', 'la1', 'Bình luận của người lạ');
  comment.run('c3', 'p2', 'admin1', 'Ông Cả trả lời người lạ');

  const reaction = db.prepare('INSERT INTO reactions (id, post_id, user_id, type) VALUES (?, ?, ?, ?)');
  reaction.run('x1', 'p1', 'vo', 'love');
  reaction.run('x2', 'p1', 'la1', 'like');

  const conv = db.prepare('INSERT INTO conversations (id, name, type, avatar, created_by) VALUES (?, ?, ?, ?, ?)');
  const convMember = db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, ?)');
  const message = db.prepare(
    'INSERT INTO messages (id, conversation_id, sender_id, content, media, type, read_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  conv.run('v1', 'Cả nhà', 'group', null, 'admin1');
  for (const id of ['admin1', 'con', 'vo']) convMember.run('v1', id, id === 'admin1' ? 'admin' : 'member');
  conv.run('v2', null, 'direct', null, 'la1');
  convMember.run('v2', 'la1', 'member');
  convMember.run('v2', 'admin1', 'member');
  message.run('m1', 'v1', 'admin1', 'Chào cả nhà', '[]', 'text', JSON.stringify(['admin1', 'con']));
  message.run('m2', 'v1', 'con', null, JSON.stringify(['/uploads/m1.tmp']), 'image', JSON.stringify(['con']));
  message.run('m3', 'v2', 'la1', 'Cháu chào bác', '[]', 'text', JSON.stringify(['la1']));
  message.run('m4', 'v2', 'admin1', 'Chào cháu', '[]', 'text', JSON.stringify(['admin1']));

  const album = db.prepare('INSERT INTO albums (id, title, description, cover_url, owner_id, type) VALUES (?, ?, ?, ?, ?, ?)');
  const photo = db.prepare('INSERT INTO photos (id, album_id, uploader_id, url, caption) VALUES (?, ?, ?, ?, ?)');
  album.run('a1', 'Tết 2024', null, '/uploads/ph1.webp', 'admin1', 'family');
  album.run('a2', 'Album người lạ', null, null, 'la1', 'family');
  photo.run('h1', 'a1', 'admin1', '/uploads/ph1.webp', 'Cả nhà');
  photo.run('h2', 'a1', 'la1', GARAGE_URL, 'Ảnh người lạ góp');

  const event = db.prepare(
    'INSERT INTO events (id, title, date, end_date, description, type, user_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  event.run('e1', 'Giỗ tổ', '2026-03-10', null, null, 'family', null, 'admin1');
  event.run('e2', 'Sinh nhật con', '2026-05-01', null, null, 'personal', 'con', 'admin1');
  event.run('e3', 'Sự kiện người lạ', '2026-06-01', '2026-06-02', null, 'family', null, 'la1');
  // Sự kiện gắn với người sẽ bị tách: sau migration vẫn phải sửa được (trigger không chặn dòng cũ)
  event.run('e4', 'Sinh nhật người lạ', '2026-07-01', null, null, 'personal', 'la1', 'admin1');

  db.prepare('INSERT INTO branches (id, name, description, root_user_id, created_by) VALUES (?, ?, ?, ?, ?)')
    .run('b1', 'Nhánh anh Con', null, 'con', 'admin1');
  db.prepare('INSERT INTO branches (id, name, description, root_user_id, created_by) VALUES (?, ?, ?, ?, ?)')
    .run('b2', 'Nhánh người lạ tự tạo', null, 'la1', 'la1');

  const share = db.prepare(
    'INSERT INTO tree_shares (id, token, created_by, branch_id, title, status, scope) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  share.run('s1', 'share-nhanh', 'admin1', 'b1', 'Nhánh', 'active', 'branch');
  share.run('s2', 'share-ca-cay', 'admin1', null, 'Cả cây', 'active', 'all');
  share.run('s3', 'share-cu', 'con', null, 'Link cũ', 'active', 'legacy');
  share.run('s4', 'share-nguoi-la', 'la1', null, 'Link người lạ', 'active', 'all');

  const invite = db.prepare(
    `INSERT INTO invite_tokens (id, token, created_by, relation_type, invitee_name, expires_at, used_by, used_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  invite.run('i1', 'moi-dang-cho', 'admin1', 'con', 'Người sắp vào', '2099-01-01 00:00:00', null, null, 'pending');
  invite.run('i2', 'moi-da-dung', 'con', 'vợ', 'Chị Google', '2099-01-01 00:00:00', 'oauth', '2024-02-01 00:00:00', 'used');
  invite.run('i3', 'moi-nguoi-la', 'la1', null, null, '2099-01-01 00:00:00', null, null, 'pending');

  const notification = db.prepare(
    'INSERT INTO notifications (id, user_id, type, title, body, data, read) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  notification.run('t1', 'admin1', 'relation_request', 'Yêu cầu quan hệ', 'Người lạ muốn nối', '{"request_id":"q1"}', 0);
  notification.run('t2', 'la1', 'comment', 'Bình luận mới', 'Ông Cả trả lời', '{"post_id":"p2"}', 1);
  notification.run('t3', 'con', 'post', 'Bài viết mới', 'Ông Cả đăng bài', '{}', 0);

  db.prepare('INSERT INTO calls (id, caller_id, conversation_id, type, status, duration) VALUES (?, ?, ?, ?, ?, ?)')
    .run('k1', 'admin1', 'v1', 'video', 'ended', 42);
}

/** Toàn bộ nội dung DB (mọi bảng, mọi dòng, cả cấu trúc) dưới dạng so sánh được. */
export function dumpDb(db: Db): Record<string, unknown> {
  const objects = db.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
  ).all() as { type: string; name: string; sql: string | null }[];
  const out: Record<string, unknown> = {
    '#schema': objects,
    '#user_version': db.pragma('user_version', { simple: true }),
  };
  for (const o of objects) {
    if (o.type === 'table') out[o.name] = db.prepare(`SELECT * FROM "${o.name}" ORDER BY rowid`).all();
  }
  return out;
}

/** Các dòng của một bảng, xếp theo khoá chính / rowid, bỏ đi những cột nêu trong `omit`. */
export function rowsWithout(db: Db, table: string, omit: string[] = []): Record<string, unknown>[] {
  const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
  return rows
    .map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !omit.includes(k)).sort(([a], [b]) => a.localeCompare(b))))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

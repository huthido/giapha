import type { Database } from 'better-sqlite3';

/**
 * Lớp chặn cuối ở tầng DB cho việc tách gia đình: dù một route quên kiểm, SQLite vẫn từ chối ghi
 * một dòng nối người / nội dung của hai gia đình khác nhau.
 *
 * Trigger chỉ chặn GHI. Việc ĐỌC đúng gia đình là trách nhiệm của route (xem lib/scope) và được
 * bộ thử cách ly kiểm. Một trigger nổ nghĩa là route có lỗi: người dùng nhận lỗi 500 và lỗi nằm
 * trong log, chứ không có dòng sai nào được ghi.
 *
 * Để trong file .ts (không phải .sql) vì bản build chỉ chép schema.sql sang dist: một file .sql
 * quên chép sẽ làm server production không khởi động được.
 */

/** Bảng nội dung mang `family_id`, kèm cột người tạo (phải là thành viên của gia đình đó). */
const OWNED_TABLES: { table: string; creator: string }[] = [
  { table: 'posts', creator: 'author_id' },
  { table: 'albums', creator: 'owner_id' },
  { table: 'events', creator: 'created_by' },
  { table: 'conversations', creator: 'created_by' },
  { table: 'branches', creator: 'created_by' },
  { table: 'invite_tokens', creator: 'created_by' },
  { table: 'tree_shares', creator: 'created_by' },
];

/** Mọi bảng có cột `family_id` không được để trống và không được đổi sau khi ghi. */
export const FAMILY_SCOPED_TABLES = [
  ...OWNED_TABLES.map(t => t.table),
  'notifications', 'relationships', 'relationship_requests', 'family_nodes',
] as const;

const isMember = (family: string, user: string) =>
  `EXISTS (SELECT 1 FROM family_members WHERE family_id = ${family} AND user_id = ${user})`;

const abortIf = (message: string, condition: string) =>
  `SELECT RAISE(ABORT, 'family_guard: ${message}') WHERE ${condition};`;

interface Guard { name: string; sql: string }

function buildGuards(): Guard[] {
  const guards: Guard[] = [];
  const add = (name: string, timing: string, body: string[], when?: string) => {
    const condition = when ? `\nWHEN ${when}` : '';
    guards.push({ name, sql: `CREATE TRIGGER ${name} ${timing}${condition}\nBEGIN\n  ${body.join('\n  ')}\nEND` });
  };
  // Trigger UPDATE OF chạy cả khi câu UPDATE ghi lại đúng giá trị cũ (route thường SET đủ mọi cột).
  // Chỉ kiểm khi giá trị THẬT SỰ đổi: không thì một dòng có sẵn trỏ tới người đã rời gia đình
  // (vd. sự kiện của tài khoản bị tách lúc migrate) sẽ không sửa được cả tiêu đề.
  const changed = (column: string) => `NEW.${column} IS NOT OLD.${column}`;

  for (const table of FAMILY_SCOPED_TABLES) {
    add(`guard_${table}_family_set`, `BEFORE INSERT ON ${table}`, [
      abortIf(`${table}.family_id trong`, 'NEW.family_id IS NULL'),
    ]);
    add(`guard_${table}_family_fixed`, `BEFORE UPDATE OF family_id ON ${table}`, [
      abortIf(`khong duoc doi ${table}.family_id`, 'NEW.family_id IS NOT OLD.family_id'),
    ]);
  }

  for (const { table, creator } of OWNED_TABLES) {
    const check = [abortIf(`${table}.${creator} khong thuoc gia dinh`, `NOT ${isMember('NEW.family_id', `NEW.${creator}`)}`)];
    add(`guard_${table}_creator_ins`, `BEFORE INSERT ON ${table}`, check);
    add(`guard_${table}_creator_upd`, `BEFORE UPDATE OF ${creator} ON ${table}`, check, changed(creator));
  }

  // Người được gắn vào sự kiện / người gốc của nhánh phải thuộc cùng gia đình
  const eventSubject = [abortIf('events.user_id khong thuoc gia dinh',
    `NEW.user_id IS NOT NULL AND NOT ${isMember('NEW.family_id', 'NEW.user_id')}`)];
  add('guard_events_subject_ins', 'BEFORE INSERT ON events', eventSubject);
  add('guard_events_subject_upd', 'BEFORE UPDATE OF user_id ON events', eventSubject, changed('user_id'));

  const branchRoot = [abortIf('branches.root_user_id khong thuoc gia dinh',
    `NOT ${isMember('NEW.family_id', 'NEW.root_user_id')}`)];
  add('guard_branches_root_ins', 'BEFORE INSERT ON branches', branchRoot);
  add('guard_branches_root_upd', 'BEFORE UPDATE OF root_user_id ON branches', branchRoot, changed('root_user_id'));

  // Link chia sẻ nhánh: nhánh phải cùng gia đình với link
  const shareBranch = [abortIf('tree_shares.branch_id thuoc gia dinh khac',
    'NEW.branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches WHERE id = NEW.branch_id AND family_id = NEW.family_id)')];
  add('guard_tree_shares_branch_ins', 'BEFORE INSERT ON tree_shares', shareBranch);
  add('guard_tree_shares_branch_upd', 'BEFORE UPDATE OF branch_id ON tree_shares', shareBranch, changed('branch_id'));

  add('guard_notifications_user_ins', 'BEFORE INSERT ON notifications', [
    abortIf('notifications.user_id khong thuoc gia dinh', `NOT ${isMember('NEW.family_id', 'NEW.user_id')}`),
  ]);

  // Quan hệ và yêu cầu quan hệ: cả hai đầu cùng gia đình
  add('guard_relationships_ends_ins', 'BEFORE INSERT ON relationships', [
    abortIf('relationships: hai dau khong cung gia dinh',
      `NOT ${isMember('NEW.family_id', 'NEW.user_id')} OR NOT ${isMember('NEW.family_id', 'NEW.related_user_id')}`),
  ]);
  add('guard_relationship_requests_ends_ins', 'BEFORE INSERT ON relationship_requests', [
    abortIf('relationship_requests: hai dau khong cung gia dinh',
      `NOT ${isMember('NEW.family_id', 'NEW.from_user_id')} OR NOT ${isMember('NEW.family_id', 'NEW.to_user_id')}`),
  ]);

  // Node trên cây: người đó là thành viên; node cha / node vợ-chồng cùng gia đình
  add('guard_family_nodes_user_ins', 'BEFORE INSERT ON family_nodes', [
    abortIf('family_nodes.user_id khong thuoc gia dinh', `NOT ${isMember('NEW.family_id', 'NEW.user_id')}`),
  ]);
  for (const link of ['parent_node_id', 'spouse_node_id']) {
    const check = [abortIf(`family_nodes.${link} thuoc gia dinh khac`,
      `NEW.${link} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM family_nodes WHERE id = NEW.${link} AND family_id = NEW.family_id)`)];
    add(`guard_family_nodes_${link}_ins`, 'BEFORE INSERT ON family_nodes', check);
    add(`guard_family_nodes_${link}_upd`, `BEFORE UPDATE OF ${link} ON family_nodes`, check, changed(link));
  }

  // Bảng con: người ghi phải là thành viên gia đình của bảng cha
  const memberOfParent = (parent: string, parentId: string, user: string) =>
    `NOT EXISTS (SELECT 1 FROM ${parent} p JOIN family_members fm ON fm.family_id = p.family_id AND fm.user_id = ${user} WHERE p.id = ${parentId})`;
  add('guard_comments_author_ins', 'BEFORE INSERT ON comments', [
    abortIf('comments.author_id khong thuoc gia dinh cua bai viet', memberOfParent('posts', 'NEW.post_id', 'NEW.author_id')),
  ]);
  add('guard_reactions_user_ins', 'BEFORE INSERT ON reactions', [
    abortIf('reactions.user_id khong thuoc gia dinh cua bai viet', memberOfParent('posts', 'NEW.post_id', 'NEW.user_id')),
  ]);
  add('guard_photos_uploader_ins', 'BEFORE INSERT ON photos', [
    abortIf('photos.uploader_id khong thuoc gia dinh cua album', memberOfParent('albums', 'NEW.album_id', 'NEW.uploader_id')),
  ]);
  add('guard_conversation_members_user_ins', 'BEFORE INSERT ON conversation_members', [
    abortIf('conversation_members.user_id khong thuoc gia dinh cua hoi thoai',
      memberOfParent('conversations', 'NEW.conversation_id', 'NEW.user_id')),
  ]);
  add('guard_messages_sender_ins', 'BEFORE INSERT ON messages', [
    abortIf('messages.sender_id khong thuoc gia dinh cua hoi thoai',
      memberOfParent('conversations', 'NEW.conversation_id', 'NEW.sender_id')),
    abortIf('messages.sender_id khong o trong hoi thoai',
      'NOT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = NEW.conversation_id AND user_id = NEW.sender_id)'),
  ]);

  return guards;
}

/** Chỉ mục cho các cột thêm khi tách gia đình. Tạo ở đây vì schema.sql chạy trước migration, lúc cột chưa có. */
const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_family_members_user ON family_members(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_family_nodes_family ON family_nodes(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_family_nodes_user ON family_nodes(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_relationships_family ON relationships(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_relationships_user ON relationships(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_rel_req_family ON relationship_requests(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_rel_req_to ON relationship_requests(to_user_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_rel_req_from ON relationship_requests(from_user_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_posts_family ON posts(family_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_albums_family ON albums(family_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_events_family ON events(family_id, date)',
  'CREATE INDEX IF NOT EXISTS idx_conversations_family ON conversations(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_branches_family ON branches(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_invite_family ON invite_tokens(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_tree_share_family ON tree_shares(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_notifications_user_family ON notifications(user_id, family_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_uploads_family ON uploads(family_id)',
  'CREATE INDEX IF NOT EXISTS idx_uploads_owner ON uploads(owner_user_id)',
];

const GUARD_PREFIX = 'guard_';

/**
 * Tạo chỉ mục và dựng lại toàn bộ trigger chặn. Gọi ở MỖI lần khởi động, sau migration: trigger
 * cũ (kể cả trigger đã bị bỏ khỏi mã) được xoá hết rồi tạo lại, nên DB luôn khớp với mã đang chạy.
 */
export function installFamilyGuards(db: Database): void {
  db.transaction(() => {
    for (const sql of INDEXES) db.exec(sql);
    const existing = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${GUARD_PREFIX}%' ESCAPE '\\'`
    ).all() as { name: string }[];
    for (const { name } of existing) db.exec(`DROP TRIGGER "${name}"`);
    for (const guard of buildGuards()) db.exec(guard.sql);
  })();
}

/** Tên các trigger chặn mà mã hiện tại định nghĩa (cho bộ thử). */
export function familyGuardNames(): string[] {
  return buildGuards().map(g => g.name);
}

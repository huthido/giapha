-- Hình dạng DB TRƯỚC khi có nhiều gia đình: đúng những gì server/src/db/schema.sql cùng các migration
-- cũ trong database.ts tạo ra ở commit edaa043 (PRAGMA user_version = 1). Dùng để dựng DB kiểu cũ
-- cho bộ thử migration. KHÔNG sửa file này theo schema mới: nó phải giữ nguyên hình dạng cũ.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  avatar TEXT,
  cover_photo TEXT,
  bio TEXT,
  date_of_birth TEXT,
  phone TEXT,
  address TEXT,
  created_at TEXT DEFAULT (datetime('now'))
, google_id TEXT, facebook_id TEXT, oauth_avatar TEXT, managed_by TEXT, gender TEXT, hometown TEXT, occupation TEXT, token_version INTEGER NOT NULL DEFAULT 0, password_set_by_other INTEGER NOT NULL DEFAULT 0, death_date TEXT);

CREATE TABLE family_nodes (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL,
  parent_node_id TEXT,
  spouse_node_id TEXT,
  generation INTEGER DEFAULT 0,
  pos_x REAL DEFAULT 0,
  pos_y REAL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE relationships (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  related_user_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (related_user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, related_user_id, relation_type)
);

CREATE TABLE posts (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  content TEXT,
  media TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE reactions (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(post_id, user_id)
);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
  FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  name TEXT,
  type TEXT NOT NULL DEFAULT 'direct',
  avatar TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE conversation_members (
  conversation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT DEFAULT 'member',
  joined_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  content TEXT,
  media TEXT DEFAULT '[]',
  type TEXT DEFAULT 'text',
  read_by TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE albums (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  cover_url TEXT,
  owner_id TEXT NOT NULL,
  type TEXT DEFAULT 'family',
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE photos (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL,
  uploader_id TEXT NOT NULL,
  url TEXT NOT NULL,
  caption TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE,
  FOREIGN KEY (uploader_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data TEXT DEFAULT '{}',
  read INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  caller_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'missed',
  duration INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (caller_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  root_user_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (root_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by)   REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  date TEXT NOT NULL,        -- YYYY-MM-DD
  end_date TEXT,             -- tuỳ chọn (cho sự kiện kéo dài nhiều ngày)
  description TEXT,
  type TEXT NOT NULL DEFAULT 'family', -- 'family' | 'personal'
  user_id TEXT,              -- nếu type='personal', gắn với người này
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id)    REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE relationship_requests (
    id TEXT PRIMARY KEY,
    from_user_id TEXT NOT NULL,
    to_user_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    message TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now')), reverse_type TEXT, replaces_type TEXT,
    FOREIGN KEY (from_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (to_user_id) REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(from_user_id, to_user_id, relation_type)
  );

CREATE TABLE tree_shares (
    id TEXT PRIMARY KEY,
    token TEXT UNIQUE NOT NULL,
    created_by TEXT NOT NULL,
    branch_id TEXT,
    title TEXT,
    password_hash TEXT,
    expires_at TEXT,
    status TEXT DEFAULT 'active',
    view_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')), scope TEXT,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (branch_id)  REFERENCES branches(id) ON DELETE SET NULL
  );

CREATE TABLE invite_tokens (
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

CREATE INDEX idx_branches_root ON branches(root_user_id);

CREATE INDEX idx_messages_conv ON messages(conversation_id, created_at);

CREATE INDEX idx_messages_sender ON messages(sender_id);

CREATE INDEX idx_posts_author ON posts(author_id, created_at);

CREATE INDEX idx_reactions_post ON reactions(post_id);

CREATE INDEX idx_comments_post ON comments(post_id, created_at);

CREATE INDEX idx_photos_album ON photos(album_id, created_at);

CREATE INDEX idx_conv_members_user ON conversation_members(user_id);

CREATE INDEX idx_relationships_user ON relationships(user_id);

CREATE INDEX idx_notifications_user ON notifications(user_id, created_at);

CREATE INDEX idx_family_nodes_user ON family_nodes(user_id);

CREATE INDEX idx_rel_req_to ON relationship_requests(to_user_id, status);

CREATE INDEX idx_rel_req_from ON relationship_requests(from_user_id, status);

CREATE INDEX idx_tree_share_token   ON tree_shares(token);

CREATE INDEX idx_tree_share_creator ON tree_shares(created_by);

CREATE INDEX idx_invite_token   ON invite_tokens(token);

CREATE INDEX idx_invite_creator ON invite_tokens(created_by);

CREATE INDEX idx_events_date    ON events(date);

CREATE INDEX idx_events_user    ON events(user_id);

CREATE INDEX idx_events_created ON events(created_by);

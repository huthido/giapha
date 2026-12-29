import { Router, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { createNotification } from './notifications';
import bcrypt from 'bcryptjs';
import type { Server } from 'socket.io';
import db from '../db/database';
import { verifyJWT, isAdmin, AuthRequest } from '../middleware/auth';
import { buildGraph, findPath, composePath } from '../lib/inferRelation';
import { REVERSE, managedEmail, isManagedEmail, MANAGED_EMAIL_SUFFIX } from '../lib/relations';
import { asyncHandler } from '../lib/safe';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let _io: Server | null = null;
export function setFamilyIO(io: Server) { _io = io; }

const router = Router();

/** A node may be edited by the member it represents, or by any admin. */
// GET /family/infer/:targetUserId  — infer kinship between current user and target
router.get('/infer/:targetUserId', verifyJWT, (req: AuthRequest, res: Response): void => {
  const from = req.userId!;
  const to   = String(req.params.targetUserId);
  if (from === to) { res.json({ term: '(chính bạn)', description: '', path: [] }); return; }

  const rels = db.prepare(
    'SELECT user_id, related_user_id, relation_type FROM relationships'
  ).all() as { user_id: string; related_user_id: string; relation_type: string }[];

  const graph = buildGraph(rels);
  const path  = findPath(from, to, graph);

  if (!path) { res.json({ term: null, description: 'Chưa có mối quan hệ nào được khai báo', path: [] }); return; }

  const nodeIds = path.map(s => s.userId);
  const users = nodeIds.length
    ? (db.prepare(`SELECT id, name FROM users WHERE id IN (${nodeIds.map(() => '?').join(',')})`)
         .all(nodeIds) as { id: string; name: string }[])
    : [];
  const nameOf = new Map(users.map(u => [u.id, u.name]));

  const { term, description } = composePath(path);
  const namedPath = path.map(s => ({ name: nameOf.get(s.userId) ?? s.userId, via: s.via }));

  res.json({ term, description, path: namedPath });
});

// GET /family/infer-between?from=userId&to=userId — giữa bất kỳ hai người
router.get('/infer-between', verifyJWT, (req: AuthRequest, res: Response): void => {
  const from = String(req.query.from ?? '');
  const to   = String(req.query.to   ?? '');
  if (!from || !to) { res.status(400).json({ error: 'Cần from và to' }); return; }
  if (from === to)  { res.json({ term: '(cùng một người)', description: '', path: [], fromName: '', toName: '' }); return; }

  const rels = db.prepare(
    'SELECT user_id, related_user_id, relation_type FROM relationships'
  ).all() as { user_id: string; related_user_id: string; relation_type: string }[];

  const graph = buildGraph(rels);
  const path  = findPath(from, to, graph);

  // Lấy tên tất cả người trong đường đi + điểm đầu/cuối
  const allIds = [from, to, ...(path ?? []).map(s => s.userId)];
  const users = (db.prepare(
    `SELECT id, name, avatar FROM users WHERE id IN (${allIds.map(() => '?').join(',')})`
  ).all(...allIds)) as { id: string; name: string; avatar: string | null }[];
  const infoOf = new Map(users.map(u => [u.id, u]));

  if (!path) {
    res.json({ term: null, description: 'Không tìm thấy đường quan hệ', path: [],
      fromName: infoOf.get(from)?.name ?? from, fromAvatar: infoOf.get(from)?.avatar ?? null,
      toName: infoOf.get(to)?.name ?? to,     toAvatar: infoOf.get(to)?.avatar ?? null,
    });
    return;
  }

  const { term, description } = composePath(path);
  // namedPath: mỗi bước gồm tên người TẠI điểm đó và nhãn quan hệ đến bước tiếp
  const namedPath = path.map(s => ({
    name:   infoOf.get(s.userId)?.name   ?? s.userId,
    avatar: infoOf.get(s.userId)?.avatar ?? null,
    via:    s.via,
  }));

  res.json({
    term, description, path: namedPath,
    fromName: infoOf.get(from)?.name ?? from, fromAvatar: infoOf.get(from)?.avatar ?? null,
    toName:   infoOf.get(to)?.name   ?? to,   toAvatar:   infoOf.get(to)?.avatar   ?? null,
  });
});

function canEditNode(nodeId: string, userId: string | undefined): boolean {
  if (isAdmin(userId)) return true;
  const node = db.prepare('SELECT user_id FROM family_nodes WHERE id = ?').get(nodeId) as { user_id?: string } | undefined;
  return !!node && node.user_id === userId;
}

router.get('/tree', verifyJWT, (req: AuthRequest, res: Response): void => {
  const me = req.userId!;

  // Admin thấy toàn bộ cây
  const admin = (db.prepare('SELECT role FROM users WHERE id = ?').get(me) as any)?.role === 'admin';

  const allNodes = db.prepare(
    // has_login = 0 khi hồ sơ còn dùng email nội bộ (chưa có đăng nhập riêng): client dựa vào
    // đó để chỉ mời người tạo sửa hộ những hồ sơ họ còn được thay mặt.
    `SELECT fn.*, u.name, u.avatar, u.bio, u.date_of_birth, u.managed_by,
            CASE WHEN u.email LIKE '%' || ? THEN 0 ELSE 1 END AS has_login
     FROM family_nodes fn
     JOIN users u ON fn.user_id = u.id
     ORDER BY fn.generation, fn.pos_x`
  ).all(MANAGED_EMAIL_SUFFIX) as any[];

  const allEdges = db.prepare(
    `SELECT r.*,
     u1.name as user_name, u2.name as related_name,
     fn1.id as from_node_id, fn2.id as to_node_id
     FROM relationships r
     JOIN users u1 ON r.user_id = u1.id
     JOIN users u2 ON r.related_user_id = u2.id
     JOIN family_nodes fn1 ON fn1.user_id = r.user_id
     JOIN family_nodes fn2 ON fn2.user_id = r.related_user_id`
  ).all() as any[];

  if (admin) { res.json({ nodes: allNodes, edges: allEdges }); return; }

  // Lọc: chỉ giữ những node có quan hệ (trực tiếp hoặc gián tiếp) với người dùng hiện tại.
  // Dùng BFS trên graph quan hệ hai chiều để tìm tập connected với `me`.
  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Set());
    adj.get(a)!.add(b);
  };
  for (const e of allEdges) {
    add(e.user_id, e.related_user_id);
    add(e.related_user_id, e.user_id);
  }

  const visible = new Set<string>([me]);
  const queue = [me];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nbr of adj.get(cur) ?? []) {
      if (!visible.has(nbr)) { visible.add(nbr); queue.push(nbr); }
    }
  }

  // Nếu người dùng cũng là người tạo tài khoản con (managed_by), thêm các con vào
  for (const n of allNodes) {
    if (n.managed_by === me && !visible.has(n.user_id)) {
      visible.add(n.user_id);
    }
  }

  const nodes = allNodes.filter((n: any) => visible.has(n.user_id));
  const edges = allEdges.filter((e: any) => visible.has(e.user_id) && visible.has(e.related_user_id));

  res.json({ nodes, edges });
});

router.put('/nodes/:id', verifyJWT, (req: AuthRequest, res: Response): void => {
  if (!canEditNode(String(req.params.id), req.userId)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const { pos_x, pos_y } = req.body;
  db.prepare('UPDATE family_nodes SET pos_x = ?, pos_y = ? WHERE id = ?')
    .run(pos_x, pos_y, req.params.id);
  res.json({ ok: true });
});

/** Chiều ngược mặc định khi ghi một quan hệ: nếu B là <X> của A thì A là <DIRECT_REVERSE[X]> của B. */
const DIRECT_REVERSE: Record<string, string> = {
  // Cha mẹ – Con
  'cha': 'con', 'mẹ': 'con', 'cha/mẹ': 'con',
  'con trai': 'cha/mẹ', 'con gái': 'cha/mẹ', 'con': 'cha/mẹ',
  // Vợ chồng
  'vợ': 'chồng', 'chồng': 'vợ',
  // Anh chị em ruột
  'anh': 'em', 'chị': 'em',
  'em trai': 'anh/chị', 'em gái': 'anh/chị', 'em': 'anh/chị',
  // Ông bà – Cháu
  'ông': 'cháu', 'bà': 'cháu',
  'cháu trai': 'ông/bà', 'cháu gái': 'ông/bà', 'cháu': 'ông/bà',
  // Chú bác cô dì cậu (và vợ/chồng của họ)
  'bác': 'cháu',
  'chú': 'cháu', 'thím': 'cháu',
  'cô': 'cháu', 'dượng': 'cháu',
  'dì': 'cháu', 'cậu': 'cháu', 'mợ': 'cháu',
  // Con dâu / Rể  →  bố/mẹ của vợ/chồng
  'rể': 'bố vợ', 'dâu': 'bố chồng',
  // Anh chị em vợ/chồng
  'anh rể': 'em', 'em rể': 'anh/chị',
  'chị dâu': 'em', 'em dâu': 'anh/chị',
  // Anh chị em họ
  'anh họ': 'em họ', 'chị họ': 'em họ', 'em họ': 'anh họ/chị họ',
  // Bố mẹ vợ/chồng
  'bố vợ': 'rể', 'mẹ vợ': 'rể',
  'bố chồng': 'dâu', 'mẹ chồng': 'dâu',
  // Quan hệ nuôi
  'cha nuôi': 'con nuôi', 'mẹ nuôi': 'con nuôi',
  'con nuôi': 'cha/mẹ nuôi', 'con trai nuôi': 'cha/mẹ nuôi', 'con gái nuôi': 'cha/mẹ nuôi',
  'anh nuôi': 'em nuôi', 'chị nuôi': 'em nuôi',
  'em nuôi': 'anh/chị nuôi', 'em trai nuôi': 'anh/chị nuôi', 'em gái nuôi': 'anh/chị nuôi',
};

type ProfileRef = { id: string; name: string; email: string | null; managed_by: string | null };

const MAX_RELATION_TYPE_LENGTH = 50;

/** Chuẩn hoá loại quan hệ client gửi lên; null nếu không hợp lệ. */
function parseRelationType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return value && value.length <= MAX_RELATION_TYPE_LENGTH ? value : null;
}

function getProfileRef(userId: string): ProfileRef | undefined {
  return db.prepare('SELECT id, name, email, managed_by FROM users WHERE id = ?').get(userId) as ProfileRef | undefined;
}

/**
 * Người đang thay mặt hồ sơ này: người đã tạo nó, và CHỈ khi hồ sơ chưa có đăng nhập
 * riêng. Một khi người thân đã được cấp tài khoản thì họ tự quyết định quan hệ của mình.
 */
function managerOf(profile: ProfileRef): string | null {
  return profile.managed_by && isManagedEmail(profile.email) ? profile.managed_by : null;
}

/** `actor` có toàn quyền với hồ sơ này không: là chính họ, hoặc đang thay mặt hồ sơ đó. */
function controlsProfile(actor: string, profile: ProfileRef): boolean {
  return profile.id === actor || managerOf(profile) === actor;
}

/** Người được quyền trả lời yêu cầu gửi tới `toUserId`: chính họ, người thay mặt hồ sơ đó, hoặc admin. */
function canAnswerRequest(actor: string | undefined, toUserId: string): boolean {
  if (!actor) return false;
  if (actor === toUserId || isAdmin(actor)) return true;
  const profile = getProfileRef(toUserId);
  return !!profile && managerOf(profile) === actor;
}

/**
 * Tìm dòng chiều ngược (a→b) đi cặp với dòng (b→a, `type`).
 * - `type` khác null: đã xác định được dòng cặp.
 * - `ambiguous`: có nhiều dòng a→b mà không dòng nào khớp → KHÔNG được đoán; nơi gọi phải
 *   từ chối thao tác, nếu không sẽ sửa/xoá nhầm dòng của một quan hệ khác giữa hai người.
 * - cả hai đều "không": hoàn toàn không có dòng chiều ngược.
 */
function findPairedReverse(a: string, b: string, type: string): { type: string | null; ambiguous: boolean } {
  const rows = db.prepare(
    'SELECT relation_type FROM relationships WHERE user_id = ? AND related_user_id = ?'
  ).all(a, b) as { relation_type: string }[];
  const expected = DIRECT_REVERSE[type];
  if (expected && rows.some(r => r.relation_type === expected)) return { type: expected, ambiguous: false };
  // Bảng suy chiều ngược không đối xứng (vd. "anh họ" → "em họ" nhưng "em họ" → "anh họ/chị họ"),
  // nên thử cả chiều kia: dòng a→b nào mà chiều ngược CỦA NÓ chính là `type`.
  const back = rows.filter(r => (DIRECT_REVERSE[r.relation_type] ?? r.relation_type) === type);
  if (back.length === 1) return { type: back[0].relation_type, ambiguous: false };
  if (rows.length === 1) return { type: rows[0].relation_type, ambiguous: false };
  return { type: null, ambiguous: rows.length > 1 };
}

const MISSING_REVERSE_ERROR =
  'Quan hệ này thiếu dòng chiều ngược nên không gửi yêu cầu đổi từ phía bạn được. Hãy xoá quan hệ này rồi khai lại.';
const AMBIGUOUS_REVERSE_ERROR =
  'Hai người này có nhiều quan hệ và không xác định được dòng chiều ngược của quan hệ này. Hãy xoá quan hệ này rồi khai lại.';

/**
 * Tạo (hoặc gửi lại) yêu cầu xác nhận quan hệ "`to` là <relationType> của `from`".
 * `reverseType` là nhãn chiều ngược sẽ ghi khi yêu cầu được chấp nhận (bỏ trống = suy từ bảng).
 * `replacesType` khác null nghĩa là yêu cầu ĐỔI loại quan hệ: khi được chấp nhận, quan hệ
 * `from → to` đang mang loại đó sẽ được thay bằng loại mới; trước đó nó giữ nguyên.
 * Trả 'duplicate' nếu đã có một yêu cầu y hệt đang chờ, 'exists' nếu quan hệ đã có sẵn.
 */
function createRelationRequest(
  from: ProfileRef, to: ProfileRef, relationType: string,
  message: string | null, reverseType: string | null, replacesType: string | null = null,
): { id: string } | 'duplicate' | 'exists' {
  // Quan hệ này đã được ghi rồi → không cần xin xác nhận lại
  const already = db.prepare(
    'SELECT 1 FROM relationships WHERE user_id = ? AND related_user_id = ? AND relation_type = ?'
  ).get(from.id, to.id, relationType);
  if (already) return 'exists';

  const existing = db.prepare(
    'SELECT id, status FROM relationship_requests WHERE from_user_id = ? AND to_user_id = ? AND relation_type = ?'
  ).get(from.id, to.id, relationType) as { id: string; status: string } | undefined;

  let id: string;
  if (existing?.status === 'pending') return 'duplicate';
  if (replacesType) {
    // Mỗi quan hệ chỉ có một yêu cầu đổi còn chờ: yêu cầu mới thay cho yêu cầu cũ, nếu không
    // bên kia chấp nhận cả hai là cặp này mang hai loại quan hệ song song.
    db.prepare(
      `UPDATE relationship_requests SET status = 'cancelled'
       WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending' AND replaces_type = ?`
    ).run(from.id, to.id, replacesType);
  }
  if (existing) {
    // Yêu cầu cũ đã bị từ chối / đã xử lý xong → cho gửi lại trên chính dòng đó
    id = existing.id;
    db.prepare(
      `UPDATE relationship_requests
       SET status = 'pending', message = ?, reverse_type = ?, replaces_type = ?, created_at = datetime('now')
       WHERE id = ?`
    ).run(message, reverseType, replacesType, id);
  } else {
    id = uuidv4();
    db.prepare(`
      INSERT INTO relationship_requests (id, from_user_id, to_user_id, relation_type, message, reverse_type, replaces_type)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, from.id, to.id, relationType, message, reverseType, replacesType);
  }

  // Báo cho người nhận, và cho người đang thay mặt hồ sơ đó (hồ sơ chưa tự đăng nhập được)
  const recipients = new Set([to.id]);
  const toManager = managerOf(to);
  if (toManager && toManager !== from.id) recipients.add(toManager);
  for (const recipient of recipients) {
    const about = recipient === to.id ? 'bạn' : to.name;
    const body = replacesType
      ? `${from.name} muốn đổi quan hệ: ${about} là ${relationType} của họ (hiện đang là ${replacesType})`
      : `${from.name} muốn khai báo ${about} là ${relationType} của họ`;
    _io?.to(`user:${recipient}`).emit('relation-request', { id, from_user_id: from.id, relation_type: relationType });
    db.prepare(`
      INSERT INTO notifications (id, user_id, type, title, body, data)
      VALUES (?, ?, 'relation_request', ?, ?, ?)
    `).run(
      uuidv4(), recipient,
      `Yêu cầu quan hệ từ ${from.name}`,
      body,
      JSON.stringify({ request_id: id })
    );
  }
  return { id };
}

// POST /family/relationships — khai "related_user_id là <relation_type> của user_id".
// Ghi thẳng chỉ khi người gọi là admin, hoặc cả hai đầu là chính họ / hồ sơ do họ tạo.
// Nếu đầu kia là người khác thì không ghi mà gửi yêu cầu để họ xác nhận (trả 202).
router.post('/relationships', verifyJWT, (req: AuthRequest, res: Response): void => {
  const { user_id, related_user_id, message } = req.body ?? {};
  const relation_type = parseRelationType(req.body?.relation_type);
  if (typeof user_id !== 'string' || typeof related_user_id !== 'string' || !user_id || !related_user_id || !relation_type) {
    res.status(400).json({ error: 'Thiếu thông tin hoặc loại quan hệ không hợp lệ' }); return;
  }
  if (user_id === related_user_id) {
    res.status(400).json({ error: 'Không thể tạo quan hệ với chính mình' }); return;
  }
  const me = req.userId!;
  const subject = getProfileRef(user_id);
  const related = getProfileRef(related_user_id);
  if (!subject || !related) { res.status(404).json({ error: 'Không tìm thấy thành viên' }); return; }

  const reverse = DIRECT_REVERSE[relation_type] || relation_type;
  const direct = isAdmin(me) || (controlsProfile(me, subject) && controlsProfile(me, related));

  if (!direct) {
    const note = typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : null;
    let result: ReturnType<typeof createRelationRequest>;
    // Bên mà người gọi đại diện (chính họ hoặc hồ sơ họ đang thay mặt) là bên GỬI yêu cầu;
    // bên còn lại phải xác nhận.
    if (controlsProfile(me, subject)) {
      result = createRelationRequest(subject, related, relation_type, note, reverse);
    } else if (controlsProfile(me, related)) {
      // Khai từ phía người kia: "<related> là <relation_type> của họ" → họ là <reverse> của <related>
      result = createRelationRequest(related, subject, reverse, note, relation_type);
    } else {
      res.status(403).json({ error: 'Một trong hai người phải là chính bạn hoặc hồ sơ do bạn tạo (chưa có đăng nhập riêng)' }); return;
    }
    if (result === 'exists') {
      res.status(409).json({ error: 'Quan hệ này đã có trên cây' }); return;
    }
    if (result === 'duplicate') {
      res.status(409).json({ error: 'Yêu cầu này đã được gửi, đang chờ xác nhận' }); return;
    }
    res.status(202).json({ ok: true, requested: true, id: result.id });
    return;
  }

  const insert = db.prepare(
    'INSERT OR IGNORE INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)'
  );
  db.transaction(() => {
    insert.run(uuidv4(), user_id, related_user_id, relation_type);
    insert.run(uuidv4(), related_user_id, user_id, reverse);
  })();
  _io?.emit('family:updated');
  res.status(201).json({ ok: true, requested: false });
});

// GET /family/relationships/between/:targetUserId — list all QH from current user → target
router.get('/relationships/between/:targetUserId', verifyJWT, (req: AuthRequest, res: Response): void => {
  const me = req.userId!;
  const target = String(req.params.targetUserId);
  const rows = db.prepare(
    'SELECT id, user_id, related_user_id, relation_type FROM relationships WHERE user_id = ? AND related_user_id = ?'
  ).all(me, target) as { id: string; user_id: string; related_user_id: string; relation_type: string }[];
  res.json(rows);
});

// PUT /family/relationships/:id — sửa relation_type (và cập nhật chiều ngược)
router.put('/relationships/:id', verifyJWT, (req: AuthRequest, res: Response): void => {
  const rel = db.prepare('SELECT * FROM relationships WHERE id = ?')
    .get(req.params.id) as { id: string; user_id: string; related_user_id: string; relation_type: string } | undefined;
  if (!rel) { res.status(404).json({ error: 'Không tìm thấy quan hệ' }); return; }

  const me = req.userId!;
  const subject = getProfileRef(rel.user_id);
  const related = getProfileRef(rel.related_user_id);
  if (!subject || !related) { res.status(404).json({ error: 'Không tìm thấy thành viên' }); return; }
  const admin = isAdmin(me);
  if (!admin && !controlsProfile(me, subject) && !controlsProfile(me, related)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const relation_type = parseRelationType(req.body?.relation_type);
  if (!relation_type) { res.status(400).json({ error: 'Loại quan hệ không hợp lệ' }); return; }
  if (relation_type === rel.relation_type) { res.json({ ok: true, requested: false }); return; }

  const reverse = DIRECT_REVERSE[relation_type] || relation_type;

  // Dòng chiều ngược đang đi cặp với quan hệ này. Không xác định được thì dừng ở đây,
  // không sửa nửa vời một chiều rồi báo thành công.
  const paired = findPairedReverse(rel.related_user_id, rel.user_id, rel.relation_type);
  if (paired.ambiguous) {
    console.warn(
      `[family] không xác định được dòng chiều ngược của quan hệ ${rel.id} ` +
      `(${rel.user_id} → ${rel.related_user_id}, "${rel.relation_type}")`
    );
    res.status(409).json({ error: AMBIGUOUS_REVERSE_ERROR }); return;
  }

  // Cùng luật với POST: đổi thẳng chỉ khi là admin hoặc người gọi đại diện cả hai bên.
  // Nếu không, bên kia phải đồng ý; quan hệ cũ giữ nguyên cho tới lúc đó.
  if (!admin && !(controlsProfile(me, subject) && controlsProfile(me, related))) {
    let result: ReturnType<typeof createRelationRequest>;
    if (controlsProfile(me, subject)) {
      result = createRelationRequest(subject, related, relation_type, null, reverse, rel.relation_type);
    } else {
      // Người gọi ở phía `related`: yêu cầu đi theo chiều related → subject, thay cho dòng
      // chiều ngược hiện tại. Không có dòng đó thì không biết phải thay cái gì.
      if (!paired.type) {
        console.warn(
          `[family] quan hệ ${rel.id} (${rel.user_id} → ${rel.related_user_id}, "${rel.relation_type}") ` +
          'không có dòng chiều ngược'
        );
        res.status(409).json({ error: MISSING_REVERSE_ERROR }); return;
      }
      result = createRelationRequest(related, subject, reverse, null, relation_type, paired.type);
    }
    if (result === 'exists') { res.status(409).json({ error: 'Quan hệ này đã có trên cây' }); return; }
    if (result === 'duplicate') { res.status(409).json({ error: 'Yêu cầu này đã được gửi, đang chờ xác nhận' }); return; }
    res.status(202).json({ ok: true, requested: true, id: result.id });
    return;
  }

  const clash = db.prepare(
    'SELECT 1 FROM relationships WHERE user_id = ? AND related_user_id = ? AND relation_type = ? AND id != ?'
  ).get(rel.user_id, rel.related_user_id, relation_type, rel.id);
  if (clash) { res.status(409).json({ error: 'Quan hệ này đã có trên cây' }); return; }

  // Chỉ đụng tới đúng dòng chiều ngược đi cặp với quan hệ này. Hai người có thể có nhiều
  // quan hệ (vd. vừa là vợ vừa là em họ) — không được đổi lẫn sang dòng của quan hệ khác.
  const oldReverse = paired.type;
  db.transaction(() => {
    db.prepare('UPDATE relationships SET relation_type = ? WHERE id = ?').run(relation_type, rel.id);
    if (oldReverse && oldReverse !== reverse) {
      const target = db.prepare(
        'SELECT 1 FROM relationships WHERE user_id = ? AND related_user_id = ? AND relation_type = ?'
      ).get(rel.related_user_id, rel.user_id, reverse);
      if (target) {
        // Dòng mang loại mới đã có sẵn → chỉ cần bỏ dòng cũ, không tạo trùng
        db.prepare(
          'DELETE FROM relationships WHERE user_id = ? AND related_user_id = ? AND relation_type = ?'
        ).run(rel.related_user_id, rel.user_id, oldReverse);
      } else {
        db.prepare(
          'UPDATE relationships SET relation_type = ? WHERE user_id = ? AND related_user_id = ? AND relation_type = ?'
        ).run(reverse, rel.related_user_id, rel.user_id, oldReverse);
      }
    }
  })();

  _io?.emit('family:updated');
  res.json({ ok: true, requested: false });
});

// DELETE /family/relationships/id/:id — xóa 1 quan hệ cụ thể (và chiều ngược)
router.delete('/relationships/id/:id', verifyJWT, (req: AuthRequest, res: Response): void => {
  const rel = db.prepare('SELECT * FROM relationships WHERE id = ?')
    .get(req.params.id) as { id: string; user_id: string; related_user_id: string; relation_type: string } | undefined;
  if (!rel) { res.status(404).json({ error: 'Không tìm thấy quan hệ' }); return; }
  if (!isAdmin(req.userId) && req.userId !== rel.user_id && req.userId !== rel.related_user_id) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  db.prepare('DELETE FROM relationships WHERE id = ?').run(rel.id);
  // Xóa chiều ngược với cùng relation_type hoặc reverse của nó
  db.prepare(
    'DELETE FROM relationships WHERE user_id = ? AND related_user_id = ?'
  ).run(rel.related_user_id, rel.user_id);
  _io?.emit('family:updated');
  res.json({ ok: true });
});

router.delete('/relationships/:userId/:relatedId', verifyJWT, (req: AuthRequest, res: Response): void => {
  if (!isAdmin(req.userId) && req.userId !== req.params.userId && req.userId !== req.params.relatedId) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  db.prepare('DELETE FROM relationships WHERE user_id = ? AND related_user_id = ?')
    .run(req.params.userId, req.params.relatedId);
  db.prepare('DELETE FROM relationships WHERE user_id = ? AND related_user_id = ?')
    .run(req.params.relatedId, req.params.userId);
  _io?.emit('family:updated');
  res.json({ ok: true });
});

// ── Relationship Requests ────────────────────────────────────────────────────

// POST /family/requests — gửi yêu cầu thiết lập quan hệ
router.post('/requests', verifyJWT, (req: AuthRequest, res: Response): void => {
  const { to_user_id, relation_type, message } = req.body as {
    to_user_id: string; relation_type: string; message?: string;
  };
  if (!to_user_id || !relation_type) {
    res.status(400).json({ error: 'Thiếu thông tin' }); return;
  }
  if (to_user_id === req.userId) {
    res.status(400).json({ error: 'Không thể gửi yêu cầu cho chính mình' }); return;
  }
  const target = typeof to_user_id === 'string' ? getProfileRef(to_user_id) : undefined;
  const sender = getProfileRef(req.userId!);
  if (!target || !sender) { res.status(404).json({ error: 'Không tìm thấy người dùng' }); return; }
  const relationType = parseRelationType(relation_type);
  if (!relationType) { res.status(400).json({ error: 'Loại quan hệ không hợp lệ' }); return; }

  const result = createRelationRequest(
    sender, target, relationType,
    typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : null,
    null,
  );
  if (result === 'exists') {
    res.status(409).json({ error: 'Quan hệ này đã có trên cây' }); return;
  }
  if (result === 'duplicate') {
    res.status(409).json({ error: 'Yêu cầu này đã được gửi, đang chờ xác nhận' }); return;
  }
  res.status(201).json({ ok: true, id: result.id });
});

// GET /family/requests — lấy yêu cầu liên quan đến tôi
router.get('/requests', verifyJWT, (req: AuthRequest, res: Response): void => {
  // Hồ sơ mình đang thay mặt: do mình tạo và chưa có đăng nhập riêng
  const MANAGED_BY_ME = `SELECT id FROM users WHERE managed_by = ? AND email LIKE '%' || ?`;

  const received = db.prepare(`
    SELECT rr.*, u.name as from_name, u.avatar as from_avatar, tu.name as to_name, tu.avatar as to_avatar
    FROM relationship_requests rr
    JOIN users u  ON rr.from_user_id = u.id
    JOIN users tu ON rr.to_user_id = tu.id
    WHERE (rr.to_user_id = ? OR rr.to_user_id IN (${MANAGED_BY_ME}))
      AND rr.status = 'pending'
    ORDER BY rr.created_at DESC
  `).all(req.userId, req.userId, MANAGED_EMAIL_SUFFIX);

  const sent = db.prepare(`
    SELECT rr.*, u.name as to_name, u.avatar as to_avatar, fu.name as from_name
    FROM relationship_requests rr
    JOIN users u  ON rr.to_user_id = u.id
    JOIN users fu ON rr.from_user_id = fu.id
    WHERE (rr.from_user_id = ? OR rr.from_user_id IN (${MANAGED_BY_ME}))
      AND rr.status = 'pending'
    ORDER BY rr.created_at DESC
  `).all(req.userId, req.userId, MANAGED_EMAIL_SUFFIX);

  res.json({ received, sent });
});

// PUT /family/requests/:id/accept — chấp nhận yêu cầu
router.put('/requests/:id/accept', verifyJWT, (req: AuthRequest, res: Response): void => {
  const rq = db.prepare('SELECT * FROM relationship_requests WHERE id = ?')
    .get(req.params.id) as any;
  if (!rq) { res.status(404).json({ error: 'Không tìm thấy yêu cầu' }); return; }
  if (!canAnswerRequest(req.userId, rq.to_user_id)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  if (rq.status !== 'pending') { res.status(400).json({ error: 'Yêu cầu đã được xử lý' }); return; }

  const reverse: string = rq.reverse_type ?? DIRECT_REVERSE[rq.relation_type] ?? rq.relation_type;
  const fromProfile = getProfileRef(rq.from_user_id);
  const toProfile = getProfileRef(rq.to_user_id);
  // Tên trong thông báo là tên người được hỏi (hồ sơ nhận), không phải người bấm chấp nhận hộ
  const toName = toProfile?.name ?? 'Ai đó';

  const insertRel = db.prepare(
    'INSERT OR IGNORE INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)'
  );
  const deleteRel = db.prepare(
    'DELETE FROM relationships WHERE user_id = ? AND related_user_id = ? AND relation_type = ?'
  );
  // Báo cho người gửi, và cho người đang thay mặt nếu bên gửi là hồ sơ chưa có đăng nhập
  const notify = new Set<string>([rq.from_user_id]);
  const fromManager = fromProfile ? managerOf(fromProfile) : null;
  if (fromManager) notify.add(fromManager);
  // Bản ghi thông báo vừa tạo, phát qua socket SAU khi transaction xong. Phát nguyên bản ghi
  // (id, tiêu đề, nội dung, thời gian) — chuông thông báo chèn thẳng object nhận được.
  const created: { user_id: string }[] = [];
  const closeRequest = (title: string, body: string) => {
    db.prepare('UPDATE relationship_requests SET status = ? WHERE id = ?').run('cancelled', rq.id);
    for (const recipient of notify) {
      created.push(createNotification(recipient, 'relation_request_closed', title, body, { request_id: rq.id }));
    }
  };

  const outcome = db.transaction((): 'accepted' | 'stale' | 'ambiguous' => {
    if (rq.replaces_type) {
      // Yêu cầu đổi loại quan hệ: bỏ cặp dòng cũ rồi mới ghi cặp mới.
      const stillThere = db.prepare(
        'SELECT 1 FROM relationships WHERE user_id = ? AND related_user_id = ? AND relation_type = ?'
      ).get(rq.from_user_id, rq.to_user_id, rq.replaces_type);
      if (!stillThere) {
        // Quan hệ cần đổi đã bị xoá hoặc đã đổi sang loại khác từ lúc gửi yêu cầu: không ghi
        // gì cả (ghi là làm sống lại quan hệ đã xoá). Đóng yêu cầu và báo cho bên gửi.
        closeRequest(
          'Yêu cầu đổi quan hệ đã bị đóng',
          `Yêu cầu đổi quan hệ với ${toName} thành "${rq.relation_type}" không còn áp dụng được vì quan hệ "${rq.replaces_type}" đã bị xoá hoặc đã đổi sang loại khác. Hãy gửi lại nếu vẫn cần.`,
        );
        return 'stale';
      }
      const paired = findPairedReverse(rq.to_user_id, rq.from_user_id, rq.replaces_type);
      if (paired.ambiguous) {
        // Quan hệ vẫn còn nhưng không xác định được dòng chiều ngược của nó: đổi là để hai
        // chiều lệch nhau. Gửi lại yêu cầu cũng sẽ vướng đúng chỗ này, nên phải nói rõ cách gỡ.
        closeRequest(
          'Yêu cầu đổi quan hệ không thực hiện được',
          `Không đổi được quan hệ với ${toName} thành "${rq.relation_type}": hai người có nhiều quan hệ và không xác định được dòng chiều ngược của quan hệ "${rq.replaces_type}". Hãy xoá quan hệ đó rồi khai lại.`,
        );
        return 'ambiguous';
      }
      deleteRel.run(rq.from_user_id, rq.to_user_id, rq.replaces_type);
      if (paired.type) deleteRel.run(rq.to_user_id, rq.from_user_id, paired.type);
    }
    db.prepare('UPDATE relationship_requests SET status = ? WHERE id = ?').run('accepted', rq.id);
    insertRel.run(uuidv4(), rq.from_user_id, rq.to_user_id, rq.relation_type);
    insertRel.run(uuidv4(), rq.to_user_id, rq.from_user_id, reverse);
    for (const recipient of notify) {
      const whose = recipient === rq.from_user_id ? 'bạn' : (fromProfile?.name ?? 'hồ sơ bạn quản lý');
      created.push(createNotification(
        recipient, 'relation_accepted',
        `${toName} đã chấp nhận quan hệ`,
        `${toName} xác nhận là ${rq.relation_type} của ${whose}`,
        { relation_type: rq.relation_type },
      ));
    }
    return 'accepted';
  })();
  for (const n of created) _io?.to(`user:${n.user_id}`).emit('notification', n);

  if (outcome === 'stale') {
    console.warn(
      `[family] yêu cầu đổi ${rq.id} đã lỗi thời, đã đóng: quan hệ "${rq.replaces_type}" ` +
      `(${rq.from_user_id} → ${rq.to_user_id}) không còn`
    );
    res.status(409).json({
      error: 'Quan hệ này đã bị xoá hoặc đã đổi từ lúc gửi yêu cầu nên yêu cầu đã được đóng. Người gửi đã được báo để gửi lại nếu cần.',
    });
    return;
  }
  if (outcome === 'ambiguous') {
    console.warn(
      `[family] yêu cầu đổi ${rq.id} bị đóng: không xác định được dòng chiều ngược của quan hệ ` +
      `"${rq.replaces_type}" (${rq.from_user_id} → ${rq.to_user_id})`
    );
    res.status(409).json({
      error: `${AMBIGUOUS_REVERSE_ERROR} Yêu cầu đã được đóng và người gửi đã được báo.`,
    });
    return;
  }
  _io?.emit('family:updated');
  res.json({ ok: true });
});

// PUT /family/requests/:id/reject — từ chối yêu cầu
router.put('/requests/:id/reject', verifyJWT, (req: AuthRequest, res: Response): void => {
  const rq = db.prepare('SELECT * FROM relationship_requests WHERE id = ?')
    .get(req.params.id) as any;
  if (!rq) { res.status(404).json({ error: 'Không tìm thấy yêu cầu' }); return; }
  if (!canAnswerRequest(req.userId, rq.to_user_id)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  if (rq.status !== 'pending') { res.status(400).json({ error: 'Yêu cầu đã được xử lý' }); return; }
  db.prepare('UPDATE relationship_requests SET status = ? WHERE id = ?').run('rejected', rq.id);
  res.json({ ok: true });
});

// ── Managed child accounts ────────────────────────────────────────────────────

// POST /family/children — cha/mẹ tạo tài khoản cho con chưa có tài khoản
router.post('/children', verifyJWT, (req: AuthRequest, res: Response): void => {
  const { name, date_of_birth, relation_type } = req.body as {
    name: string; date_of_birth?: string; relation_type: string;
  };
  if (!name || !relation_type) {
    res.status(400).json({ error: 'Thiếu tên hoặc loại quan hệ' }); return;
  }
  const childId   = uuidv4();
  const nodeId    = uuidv4();
  const internalEmail = `managed_${childId}@family.internal`;
  const dummyHash = `__managed__${childId}`;

  db.prepare(`INSERT INTO users (id, name, email, password, role, date_of_birth, managed_by) VALUES (?, ?, ?, ?, 'member', ?, ?)`)
    .run(childId, name, internalEmail, dummyHash, date_of_birth ?? null, req.userId);
  db.prepare(`INSERT INTO family_nodes (id, user_id, generation, pos_x, pos_y) VALUES (?, ?, 0, 0, 0)`)
    .run(nodeId, childId);

  const reverseMap: Record<string, string> = {
    'con trai': 'cha/mẹ', 'con gái': 'cha/mẹ', 'con': 'cha/mẹ',
    'con nuôi': 'cha/mẹ nuôi', 'con trai nuôi': 'cha/mẹ nuôi', 'con gái nuôi': 'cha/mẹ nuôi',
  };
  db.prepare('INSERT OR IGNORE INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)')
    .run(uuidv4(), req.userId, childId, relation_type);
  const reverse = reverseMap[relation_type] ?? 'cha/mẹ';
  db.prepare('INSERT OR IGNORE INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)')
    .run(uuidv4(), childId, req.userId, reverse);

  _io?.emit('family:updated');
  res.status(201).json({ ok: true, child_id: childId });
});

// ── Tạo tài khoản cho người thân ─────────────────────────────────────────────

// POST /family/relatives — tạo tài khoản cho người thân bất kỳ.
// Có email + password → tài khoản đăng nhập được ngay; không có → hồ sơ được quản lý
// (giống /children) và có thể cấp đăng nhập sau qua PUT /relatives/:userId/credentials.
router.post('/relatives', verifyJWT, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const { name, relation_type, date_of_birth, gender, email, password } = req.body as {
    name?: string; relation_type?: string; date_of_birth?: string;
    gender?: string; email?: string; password?: string;
  };
  if (typeof name !== 'string' || !name.trim() || typeof relation_type !== 'string' || !relation_type) {
    res.status(400).json({ error: 'Thiếu tên hoặc loại quan hệ' }); return;
  }
  if ((date_of_birth != null && typeof date_of_birth !== 'string') || (gender != null && typeof gender !== 'string')) {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }

  const relativeId = uuidv4();
  let finalEmail: string;
  let passwordHash: string;

  if (email) {
    if (typeof email !== 'string' || !EMAIL_RE.test(email) || isManagedEmail(email)) {
      res.status(400).json({ error: 'Email không hợp lệ' }); return;
    }
    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ error: 'Mật khẩu phải có ít nhất 8 ký tự' }); return;
    }
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) { res.status(409).json({ error: 'Email đã được sử dụng' }); return; }
    finalEmail = email;
    passwordHash = await bcrypt.hash(password, 10);
  } else {
    finalEmail = managedEmail(relativeId);
    passwordHash = `__managed__${relativeId}`;
  }

  db.prepare(`
    INSERT INTO users (id, name, email, password, role, date_of_birth, gender, managed_by, password_set_by_other)
    VALUES (?, ?, ?, ?, 'member', ?, ?, ?, ?)
  `).run(relativeId, name.trim(), finalEmail, passwordHash, date_of_birth ?? null, gender ?? null, req.userId,
    email ? 1 : 0); // mật khẩu do người tạo đặt: nhắc chủ tài khoản đổi sau khi đăng nhập
  db.prepare('INSERT INTO family_nodes (id, user_id, generation, pos_x, pos_y) VALUES (?, ?, 0, 0, 0)')
    .run(uuidv4(), relativeId);

  db.prepare('INSERT OR IGNORE INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)')
    .run(uuidv4(), req.userId, relativeId, relation_type);
  const reverse = REVERSE[relation_type] ?? relation_type;
  db.prepare('INSERT OR IGNORE INTO relationships (id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?)')
    .run(uuidv4(), relativeId, req.userId, reverse);

  _io?.emit('family:updated');
  res.status(201).json({ ok: true, user_id: relativeId, can_login: !!email });
}));

// PUT /family/relatives/:userId/credentials — cấp email + mật khẩu cho tài khoản
// được quản lý (chỉ người tạo hoặc admin; không dùng được để đổi mật khẩu tài khoản thật).
router.put('/relatives/:userId/credentials', verifyJWT, asyncHandler(async (req: AuthRequest, res: Response): Promise<void> => {
  const target = db.prepare('SELECT id, email, managed_by FROM users WHERE id = ?')
    .get(req.params.userId) as { id: string; email: string; managed_by: string | null } | undefined;
  if (!target) { res.status(404).json({ error: 'Không tìm thấy người dùng' }); return; }
  if (target.managed_by !== req.userId && !isAdmin(req.userId)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  if (!isManagedEmail(target.email)) {
    res.status(400).json({ error: 'Tài khoản này đã có thông tin đăng nhập' }); return;
  }

  const { email, password } = req.body as { email?: string; password?: string };
  if (typeof email !== 'string' || !EMAIL_RE.test(email) || isManagedEmail(email)) {
    res.status(400).json({ error: 'Email không hợp lệ' }); return;
  }
  if (typeof password !== 'string' || password.length < 8) {
    res.status(400).json({ error: 'Mật khẩu phải có ít nhất 8 ký tự' }); return;
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) { res.status(409).json({ error: 'Email đã được sử dụng' }); return; }

  const hashed = await bcrypt.hash(password, 10);
  db.prepare('UPDATE users SET email = ?, password = ?, password_set_by_other = 1 WHERE id = ?')
    .run(email, hashed, target.id);
  // Cây đang mở ở các tab khác phải tải lại để biết hồ sơ này đã có đăng nhập riêng (has_login)
  _io?.emit('family:updated');
  res.json({ ok: true });
}));

router.put('/nodes/:id/generation', verifyJWT, (req: AuthRequest, res: Response): void => {
  if (!canEditNode(String(req.params.id), req.userId)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const { generation, parent_node_id, spouse_node_id } = req.body;
  db.prepare(
    'UPDATE family_nodes SET generation = COALESCE(?, generation), parent_node_id = COALESCE(?, parent_node_id), spouse_node_id = COALESCE(?, spouse_node_id) WHERE id = ?'
  ).run(generation ?? null, parent_node_id ?? null, spouse_node_id ?? null, req.params.id);
  res.json({ ok: true });
});

export default router;

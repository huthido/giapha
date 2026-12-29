import { Router, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import bcrypt from 'bcryptjs';
import type { Server } from 'socket.io';
import db from '../db/database';
import { requireFamily, inFamily, FamilyRequest } from '../middleware/auth';
import { createNotification, NotificationRow } from './notifications';
import { buildGraph, findPath, composePath } from '../lib/inferRelation';
import { REVERSE, managedEmail, isManagedEmail, MANAGED_EMAIL_SUFFIX } from '../lib/relations';
import { addFamilyMember, roleInFamily } from '../lib/families';
import { memberInFamily, nodeInFamily } from '../lib/scope';
import { bindIO, emitToFamily, emitToMember } from '../socket/rooms';

/**
 * Cây gia phả của GIA ĐÌNH ĐANG MỞ: node, quan hệ, yêu cầu quan hệ, hồ sơ người thân. Mọi câu
 * lệnh ở đây đều lọc theo `req.familyId`, và mọi id người / node / quan hệ / yêu cầu do client
 * gửi lên phải thuộc gia đình đó — không thì trả 404 như không tồn tại. Một người ở hai gia đình
 * có hai vị trí và hai bộ quan hệ tách hẳn nhau.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** index.ts gọi lúc khởi động; máy chủ socket dùng chung nằm ở socket/rooms.ts. */
export function setFamilyIO(io: Server) { bindIO(io); }

const router = Router();

type RelationRow = { user_id: string; related_user_id: string; relation_type: string };

/** Mọi quan hệ của một gia đình (đầu vào cho việc suy quan hệ họ hàng). */
function relationsOf(familyId: string): RelationRow[] {
  return db.prepare(
    'SELECT user_id, related_user_id, relation_type FROM relationships WHERE family_id = ?'
  ).all(familyId) as RelationRow[];
}

const MEMBER_NOT_FOUND = { error: 'Không tìm thấy thành viên' };

// GET /family/infer/:targetUserId  — infer kinship between current user and target
router.get('/infer/:targetUserId', requireFamily, inFamily((req, res): void => {
  const from = req.userId;
  const to   = String(req.params.targetUserId);
  if (from === to) { res.json({ term: '(chính bạn)', description: '', path: [] }); return; }
  if (!memberInFamily(req.familyId, to)) { res.status(404).json(MEMBER_NOT_FOUND); return; }

  const graph = buildGraph(relationsOf(req.familyId));
  const path  = findPath(from, to, graph);

  if (!path) { res.json({ term: null, description: 'Chưa có mối quan hệ nào được khai báo', path: [] }); return; }

  // Mọi id trên đường đi lấy từ quan hệ của gia đình này nên đều là thành viên
  const nodeIds = path.map(s => s.userId);
  const users = nodeIds.length
    ? (db.prepare(`SELECT id, name FROM users WHERE id IN (${nodeIds.map(() => '?').join(',')})`)
         .all(nodeIds) as { id: string; name: string }[])
    : [];
  const nameOf = new Map(users.map(u => [u.id, u.name]));

  const { term, description } = composePath(path);
  const namedPath = path.map(s => ({ name: nameOf.get(s.userId) ?? s.userId, via: s.via }));

  res.json({ term, description, path: namedPath });
}));

// GET /family/infer-between?from=userId&to=userId — giữa hai thành viên bất kỳ của gia đình
router.get('/infer-between', requireFamily, inFamily((req, res): void => {
  const from = String(req.query.from ?? '');
  const to   = String(req.query.to   ?? '');
  if (!from || !to) { res.status(400).json({ error: 'Cần from và to' }); return; }
  // Kiểm tư cách thành viên TRƯỚC mọi thứ khác: route này trả tên và ảnh của `from` / `to`
  if (!memberInFamily(req.familyId, from) || !memberInFamily(req.familyId, to)) {
    res.status(404).json(MEMBER_NOT_FOUND); return;
  }
  if (from === to)  { res.json({ term: '(cùng một người)', description: '', path: [], fromName: '', toName: '' }); return; }

  const graph = buildGraph(relationsOf(req.familyId));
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
}));

/**
 * Node mà người gọi được sửa: node của gia đình đang mở, và là node của chính họ hoặc họ là admin
 * gia đình. 'missing' khi node không thuộc gia đình này (kể cả khi nó có thật ở gia đình khác).
 */
function editableNode(req: FamilyRequest, nodeId: string): 'ok' | 'missing' | 'forbidden' {
  const node = nodeInFamily(req.familyId, nodeId);
  if (!node) return 'missing';
  return req.familyRole === 'admin' || node.user_id === req.userId ? 'ok' : 'forbidden';
}

/** Trả lời 404 / 403 và trả true nếu người gọi không được sửa node `:id`. */
function refuseNodeEdit(req: FamilyRequest, res: Response): boolean {
  const verdict = editableNode(req, String(req.params.id));
  if (verdict === 'missing') { res.status(404).json({ error: 'Không tìm thấy' }); return true; }
  if (verdict === 'forbidden') { res.status(403).json({ error: 'Không có quyền' }); return true; }
  return false;
}

router.get('/tree', requireFamily, inFamily((req, res): void => {
  const me = req.userId;

  // Chỉ node của người CÒN là thành viên: người đã rời / bị tách khỏi gia đình vẫn còn dòng node
  // cũ trong DB (để khi được mời lại thì về đúng chỗ) nhưng không hiện trên cây.
  const allNodes = db.prepare(
    // has_login = 0 khi hồ sơ còn dùng email nội bộ (chưa có đăng nhập riêng): client dựa vào
    // đó để chỉ mời người tạo sửa hộ những hồ sơ họ còn được thay mặt.
    `SELECT fn.*, u.name, u.avatar, u.bio, u.date_of_birth, u.managed_by,
            CASE WHEN u.email LIKE '%' || ? THEN 0 ELSE 1 END AS has_login
     FROM family_nodes fn
     JOIN family_members m ON m.family_id = fn.family_id AND m.user_id = fn.user_id
     JOIN users u ON fn.user_id = u.id
     WHERE fn.family_id = ?
     ORDER BY fn.generation, fn.pos_x`
  ).all(MANAGED_EMAIL_SUFFIX, req.familyId) as any[];
  const memberIds = new Set<string>(allNodes.map(n => n.user_id));

  const allEdges = (db.prepare(
    `SELECT r.*,
     u1.name as user_name, u2.name as related_name,
     fn1.id as from_node_id, fn2.id as to_node_id
     FROM relationships r
     JOIN users u1 ON r.user_id = u1.id
     JOIN users u2 ON r.related_user_id = u2.id
     JOIN family_nodes fn1 ON fn1.family_id = r.family_id AND fn1.user_id = r.user_id
     JOIN family_nodes fn2 ON fn2.family_id = r.family_id AND fn2.user_id = r.related_user_id
     WHERE r.family_id = ?`
  ).all(req.familyId) as any[]).filter(e => memberIds.has(e.user_id) && memberIds.has(e.related_user_id));

  // Admin của gia đình thấy toàn bộ cây của gia đình
  if (req.familyRole === 'admin') { res.json({ nodes: allNodes, edges: allEdges }); return; }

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
}));

router.put('/nodes/:id', requireFamily, inFamily((req, res): void => {
  if (refuseNodeEdit(req, res)) return;
  const { pos_x, pos_y } = req.body ?? {};
  if (typeof pos_x !== 'number' || typeof pos_y !== 'number' || !Number.isFinite(pos_x) || !Number.isFinite(pos_y)) {
    res.status(400).json({ error: 'Toạ độ không hợp lệ' }); return;
  }
  db.prepare('UPDATE family_nodes SET pos_x = ?, pos_y = ? WHERE id = ? AND family_id = ?')
    .run(pos_x, pos_y, req.params.id, req.familyId);
  res.json({ ok: true });
}));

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

/** Hồ sơ của một THÀNH VIÊN gia đình này; undefined nếu id đó không thuộc gia đình (hoặc không tồn tại). */
function getProfileRef(familyId: string, userId: unknown): ProfileRef | undefined {
  if (typeof userId !== 'string' || !userId) return undefined;
  return db.prepare(
    `SELECT u.id, u.name, u.email, u.managed_by
     FROM users u JOIN family_members m ON m.user_id = u.id AND m.family_id = ?
     WHERE u.id = ?`
  ).get(familyId, userId) as ProfileRef | undefined;
}

/**
 * Người đang thay mặt hồ sơ này trong gia đình: người đã tạo nó, CHỈ khi hồ sơ chưa có đăng nhập
 * riêng (một khi người thân đã được cấp tài khoản thì họ tự quyết định quan hệ của mình) và người
 * tạo còn là thành viên của gia đình này.
 */
function managerOf(familyId: string, profile: ProfileRef): string | null {
  if (!profile.managed_by || !isManagedEmail(profile.email)) return null;
  return memberInFamily(familyId, profile.managed_by) ? profile.managed_by : null;
}

/** `actor` có toàn quyền với hồ sơ này không: là chính họ, hoặc đang thay mặt hồ sơ đó. */
function controlsProfile(familyId: string, actor: string, profile: ProfileRef): boolean {
  return profile.id === actor || managerOf(familyId, profile) === actor;
}

/** Người được quyền trả lời yêu cầu gửi tới `toUserId`: chính họ, người thay mặt hồ sơ đó, hoặc admin gia đình. */
function canAnswerRequest(req: FamilyRequest, toUserId: string): boolean {
  if (req.userId === toUserId || req.familyRole === 'admin') return true;
  const profile = getProfileRef(req.familyId, toUserId);
  return !!profile && managerOf(req.familyId, profile) === req.userId;
}

/**
 * Tìm dòng chiều ngược (a→b) đi cặp với dòng (b→a, `type`) trong gia đình này.
 * - `type` khác null: đã xác định được dòng cặp.
 * - `ambiguous`: có nhiều dòng a→b mà không dòng nào khớp → KHÔNG được đoán; nơi gọi phải
 *   từ chối thao tác, nếu không sẽ sửa/xoá nhầm dòng của một quan hệ khác giữa hai người.
 * - cả hai đều "không": hoàn toàn không có dòng chiều ngược.
 */
function findPairedReverse(familyId: string, a: string, b: string, type: string): { type: string | null; ambiguous: boolean } {
  const rows = db.prepare(
    'SELECT relation_type FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ?'
  ).all(familyId, a, b) as { relation_type: string }[];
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

/** Ghi một cặp quan hệ hai chiều trong gia đình (bỏ qua dòng đã có). Gọi trong transaction của nơi gọi. */
function insertRelationPair(familyId: string, a: string, b: string, type: string, reverse: string): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO relationships (id, family_id, user_id, related_user_id, relation_type) VALUES (?, ?, ?, ?, ?)'
  );
  insert.run(uuidv4(), familyId, a, b, type);
  insert.run(uuidv4(), familyId, b, a, reverse);
}

/**
 * Tạo (hoặc gửi lại) yêu cầu xác nhận quan hệ "`to` là <relationType> của `from`" trong gia đình
 * `familyId` (cả hai đã được nơi gọi xác nhận là thành viên).
 * `reverseType` là nhãn chiều ngược sẽ ghi khi yêu cầu được chấp nhận (bỏ trống = suy từ bảng).
 * `replacesType` khác null nghĩa là yêu cầu ĐỔI loại quan hệ: khi được chấp nhận, quan hệ
 * `from → to` đang mang loại đó sẽ được thay bằng loại mới; trước đó nó giữ nguyên.
 * Trả 'duplicate' nếu đã có một yêu cầu y hệt đang chờ, 'exists' nếu quan hệ đã có sẵn.
 */
function createRelationRequest(
  familyId: string,
  from: ProfileRef, to: ProfileRef, relationType: string,
  message: string | null, reverseType: string | null, replacesType: string | null = null,
): { id: string } | 'duplicate' | 'exists' {
  // Người (và sự kiện socket) cần báo, phát SAU khi transaction ghi xong
  const recipients = new Set([to.id]);
  const toManager = managerOf(familyId, to);
  if (toManager && toManager !== from.id) recipients.add(toManager);

  const result = db.transaction((): { id: string } | 'duplicate' | 'exists' => {
    // Quan hệ này đã được ghi rồi → không cần xin xác nhận lại
    const already = db.prepare(
      'SELECT 1 FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ?'
    ).get(familyId, from.id, to.id, relationType);
    if (already) return 'exists';

    const existing = db.prepare(
      `SELECT id, status FROM relationship_requests
       WHERE family_id = ? AND from_user_id = ? AND to_user_id = ? AND relation_type = ?`
    ).get(familyId, from.id, to.id, relationType) as { id: string; status: string } | undefined;

    let id: string;
    if (existing?.status === 'pending') return 'duplicate';
    if (replacesType) {
      // Mỗi quan hệ chỉ có một yêu cầu đổi còn chờ: yêu cầu mới thay cho yêu cầu cũ, nếu không
      // bên kia chấp nhận cả hai là cặp này mang hai loại quan hệ song song.
      db.prepare(
        `UPDATE relationship_requests SET status = 'cancelled'
         WHERE family_id = ? AND from_user_id = ? AND to_user_id = ? AND status = 'pending' AND replaces_type = ?`
      ).run(familyId, from.id, to.id, replacesType);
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
        INSERT INTO relationship_requests (id, family_id, from_user_id, to_user_id, relation_type, message, reverse_type, replaces_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, familyId, from.id, to.id, relationType, message, reverseType, replacesType);
    }

    // Báo cho người nhận, và cho người đang thay mặt hồ sơ đó (hồ sơ chưa tự đăng nhập được)
    for (const recipient of recipients) {
      const about = recipient === to.id ? 'bạn' : to.name;
      const body = replacesType
        ? `${from.name} muốn đổi quan hệ: ${about} là ${relationType} của họ (hiện đang là ${replacesType})`
        : `${from.name} muốn khai báo ${about} là ${relationType} của họ`;
      createNotification(familyId, recipient, 'relation_request', `Yêu cầu quan hệ từ ${from.name}`, body, { request_id: id });
    }
    return { id };
  })();

  if (typeof result === 'object') {
    for (const recipient of recipients) {
      emitToMember(familyId, recipient, 'relation-request', { id: result.id, from_user_id: from.id, relation_type: relationType });
    }
  }
  return result;
}

// POST /family/relationships — khai "related_user_id là <relation_type> của user_id".
// Ghi thẳng chỉ khi người gọi là admin gia đình, hoặc cả hai đầu là chính họ / hồ sơ do họ tạo.
// Nếu đầu kia là người khác thì không ghi mà gửi yêu cầu để họ xác nhận (trả 202).
router.post('/relationships', requireFamily, inFamily((req, res): void => {
  const { user_id, related_user_id, message } = req.body ?? {};
  const relation_type = parseRelationType(req.body?.relation_type);
  if (typeof user_id !== 'string' || typeof related_user_id !== 'string' || !user_id || !related_user_id || !relation_type) {
    res.status(400).json({ error: 'Thiếu thông tin hoặc loại quan hệ không hợp lệ' }); return;
  }
  if (user_id === related_user_id) {
    res.status(400).json({ error: 'Không thể tạo quan hệ với chính mình' }); return;
  }
  const me = req.userId;
  const fid = req.familyId;
  // Cả hai đầu phải là thành viên của gia đình đang mở
  const subject = getProfileRef(fid, user_id);
  const related = getProfileRef(fid, related_user_id);
  if (!subject || !related) { res.status(404).json(MEMBER_NOT_FOUND); return; }

  const reverse = DIRECT_REVERSE[relation_type] || relation_type;
  const direct = req.familyRole === 'admin' || (controlsProfile(fid, me, subject) && controlsProfile(fid, me, related));

  if (!direct) {
    const note = typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : null;
    let result: ReturnType<typeof createRelationRequest>;
    // Bên mà người gọi đại diện (chính họ hoặc hồ sơ họ đang thay mặt) là bên GỬI yêu cầu;
    // bên còn lại phải xác nhận.
    if (controlsProfile(fid, me, subject)) {
      result = createRelationRequest(fid, subject, related, relation_type, note, reverse);
    } else if (controlsProfile(fid, me, related)) {
      // Khai từ phía người kia: "<related> là <relation_type> của họ" → họ là <reverse> của <related>
      result = createRelationRequest(fid, related, subject, reverse, note, relation_type);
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

  db.transaction(() => insertRelationPair(fid, user_id, related_user_id, relation_type, reverse))();
  emitToFamily(fid, 'family:updated');
  res.status(201).json({ ok: true, requested: false });
}));

// GET /family/relationships/between/:targetUserId — list all QH from current user → target
router.get('/relationships/between/:targetUserId', requireFamily, inFamily((req, res): void => {
  const target = String(req.params.targetUserId);
  const rows = db.prepare(
    `SELECT id, user_id, related_user_id, relation_type FROM relationships
     WHERE family_id = ? AND user_id = ? AND related_user_id = ?`
  ).all(req.familyId, req.userId, target) as { id: string; user_id: string; related_user_id: string; relation_type: string }[];
  res.json(rows);
}));

type RelationshipRow = { id: string; family_id: string; user_id: string; related_user_id: string; relation_type: string };

/** Một quan hệ CỦA gia đình đang mở theo id; undefined nếu không có hoặc thuộc gia đình khác. */
function relationshipInFamily(familyId: string, id: unknown): RelationshipRow | undefined {
  if (typeof id !== 'string' || !id) return undefined;
  return db.prepare('SELECT * FROM relationships WHERE id = ? AND family_id = ?').get(id, familyId) as RelationshipRow | undefined;
}

// PUT /family/relationships/:id — sửa relation_type (và cập nhật chiều ngược)
router.put('/relationships/:id', requireFamily, inFamily((req, res): void => {
  const fid = req.familyId;
  const rel = relationshipInFamily(fid, req.params.id);
  if (!rel) { res.status(404).json({ error: 'Không tìm thấy quan hệ' }); return; }

  const me = req.userId;
  const subject = getProfileRef(fid, rel.user_id);
  const related = getProfileRef(fid, rel.related_user_id);
  if (!subject || !related) { res.status(404).json(MEMBER_NOT_FOUND); return; }
  const admin = req.familyRole === 'admin';
  if (!admin && !controlsProfile(fid, me, subject) && !controlsProfile(fid, me, related)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const relation_type = parseRelationType(req.body?.relation_type);
  if (!relation_type) { res.status(400).json({ error: 'Loại quan hệ không hợp lệ' }); return; }
  if (relation_type === rel.relation_type) { res.json({ ok: true, requested: false }); return; }

  const reverse = DIRECT_REVERSE[relation_type] || relation_type;

  // Dòng chiều ngược đang đi cặp với quan hệ này. Không xác định được thì dừng ở đây,
  // không sửa nửa vời một chiều rồi báo thành công.
  const paired = findPairedReverse(fid, rel.related_user_id, rel.user_id, rel.relation_type);
  if (paired.ambiguous) {
    console.warn(
      `[family] không xác định được dòng chiều ngược của quan hệ ${rel.id} ` +
      `(${rel.user_id} → ${rel.related_user_id}, "${rel.relation_type}")`
    );
    res.status(409).json({ error: AMBIGUOUS_REVERSE_ERROR }); return;
  }

  // Cùng luật với POST: đổi thẳng chỉ khi là admin hoặc người gọi đại diện cả hai bên.
  // Nếu không, bên kia phải đồng ý; quan hệ cũ giữ nguyên cho tới lúc đó.
  if (!admin && !(controlsProfile(fid, me, subject) && controlsProfile(fid, me, related))) {
    let result: ReturnType<typeof createRelationRequest>;
    if (controlsProfile(fid, me, subject)) {
      result = createRelationRequest(fid, subject, related, relation_type, null, reverse, rel.relation_type);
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
      result = createRelationRequest(fid, related, subject, reverse, null, relation_type, paired.type);
    }
    if (result === 'exists') { res.status(409).json({ error: 'Quan hệ này đã có trên cây' }); return; }
    if (result === 'duplicate') { res.status(409).json({ error: 'Yêu cầu này đã được gửi, đang chờ xác nhận' }); return; }
    res.status(202).json({ ok: true, requested: true, id: result.id });
    return;
  }

  const clash = db.prepare(
    `SELECT 1 FROM relationships
     WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ? AND id != ?`
  ).get(fid, rel.user_id, rel.related_user_id, relation_type, rel.id);
  if (clash) { res.status(409).json({ error: 'Quan hệ này đã có trên cây' }); return; }

  // Chỉ đụng tới đúng dòng chiều ngược đi cặp với quan hệ này. Hai người có thể có nhiều
  // quan hệ (vd. vừa là vợ vừa là em họ) — không được đổi lẫn sang dòng của quan hệ khác.
  const oldReverse = paired.type;
  db.transaction(() => {
    db.prepare('UPDATE relationships SET relation_type = ? WHERE id = ? AND family_id = ?').run(relation_type, rel.id, fid);
    if (oldReverse && oldReverse !== reverse) {
      const target = db.prepare(
        'SELECT 1 FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ?'
      ).get(fid, rel.related_user_id, rel.user_id, reverse);
      if (target) {
        // Dòng mang loại mới đã có sẵn → chỉ cần bỏ dòng cũ, không tạo trùng
        db.prepare(
          'DELETE FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ?'
        ).run(fid, rel.related_user_id, rel.user_id, oldReverse);
      } else {
        db.prepare(
          `UPDATE relationships SET relation_type = ?
           WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ?`
        ).run(reverse, fid, rel.related_user_id, rel.user_id, oldReverse);
      }
    }
  })();

  emitToFamily(fid, 'family:updated');
  res.json({ ok: true, requested: false });
}));

// DELETE /family/relationships/id/:id — xóa 1 quan hệ cụ thể (và chiều ngược)
router.delete('/relationships/id/:id', requireFamily, inFamily((req, res): void => {
  const fid = req.familyId;
  const rel = relationshipInFamily(fid, req.params.id);
  if (!rel) { res.status(404).json({ error: 'Không tìm thấy quan hệ' }); return; }
  if (req.familyRole !== 'admin' && req.userId !== rel.user_id && req.userId !== rel.related_user_id) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  db.transaction(() => {
    db.prepare('DELETE FROM relationships WHERE id = ? AND family_id = ?').run(rel.id, fid);
    // Xóa chiều ngược với cùng relation_type hoặc reverse của nó
    db.prepare(
      'DELETE FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ?'
    ).run(fid, rel.related_user_id, rel.user_id);
  })();
  emitToFamily(fid, 'family:updated');
  res.json({ ok: true });
}));

router.delete('/relationships/:userId/:relatedId', requireFamily, inFamily((req, res): void => {
  const fid = req.familyId;
  const userId = String(req.params.userId);
  const relatedId = String(req.params.relatedId);
  if (!memberInFamily(fid, userId) || !memberInFamily(fid, relatedId)) {
    res.status(404).json(MEMBER_NOT_FOUND); return;
  }
  if (req.familyRole !== 'admin' && req.userId !== userId && req.userId !== relatedId) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const remove = db.prepare('DELETE FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ?');
  db.transaction(() => {
    remove.run(fid, userId, relatedId);
    remove.run(fid, relatedId, userId);
  })();
  emitToFamily(fid, 'family:updated');
  res.json({ ok: true });
}));

// ── Relationship Requests ────────────────────────────────────────────────────

// POST /family/requests — gửi yêu cầu thiết lập quan hệ tới một thành viên của gia đình
router.post('/requests', requireFamily, inFamily((req, res): void => {
  const { to_user_id, relation_type, message } = (req.body ?? {}) as {
    to_user_id?: unknown; relation_type?: unknown; message?: unknown;
  };
  if (!to_user_id || !relation_type) {
    res.status(400).json({ error: 'Thiếu thông tin' }); return;
  }
  if (to_user_id === req.userId) {
    res.status(400).json({ error: 'Không thể gửi yêu cầu cho chính mình' }); return;
  }
  const target = getProfileRef(req.familyId, to_user_id);
  const sender = getProfileRef(req.familyId, req.userId);
  if (!target || !sender) { res.status(404).json({ error: 'Không tìm thấy người dùng' }); return; }
  const relationType = parseRelationType(relation_type);
  if (!relationType) { res.status(400).json({ error: 'Loại quan hệ không hợp lệ' }); return; }

  const result = createRelationRequest(
    req.familyId, sender, target, relationType,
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
}));

/**
 * Điều kiện "yêu cầu còn hiệu lực trong gia đình này": thuộc gia đình đang mở VÀ cả người gửi lẫn
 * người nhận còn là thành viên. Yêu cầu của người đã rời / bị tách khỏi gia đình vẫn nằm trong DB
 * (không ai xoá) nhưng không hiện ra và không chấp nhận được; họ được mời lại thì nó sống lại.
 * Dùng với bí danh `rr`; tham số: familyId.
 */
const LIVE_REQUEST = `rr.family_id = ?
  AND EXISTS (SELECT 1 FROM family_members x WHERE x.family_id = rr.family_id AND x.user_id = rr.from_user_id)
  AND EXISTS (SELECT 1 FROM family_members x WHERE x.family_id = rr.family_id AND x.user_id = rr.to_user_id)`;

interface RequestRow {
  id: string; family_id: string; from_user_id: string; to_user_id: string; relation_type: string;
  message: string | null; status: string; reverse_type: string | null; replaces_type: string | null;
}

function liveRequest(familyId: string, id: unknown): RequestRow | undefined {
  if (typeof id !== 'string' || !id) return undefined;
  return db.prepare(`SELECT rr.* FROM relationship_requests rr WHERE rr.id = ? AND ${LIVE_REQUEST}`)
    .get(id, familyId) as RequestRow | undefined;
}

// GET /family/requests — lấy yêu cầu liên quan đến tôi trong gia đình đang mở
router.get('/requests', requireFamily, inFamily((req, res): void => {
  // Hồ sơ mình đang thay mặt trong gia đình này: do mình tạo và chưa có đăng nhập riêng
  const MANAGED_BY_ME = `SELECT u.id FROM users u
    JOIN family_members fm ON fm.user_id = u.id AND fm.family_id = ?
    WHERE u.managed_by = ? AND u.email LIKE '%' || ?`;
  const mine = [req.userId, req.familyId, req.userId, MANAGED_EMAIL_SUFFIX, req.familyId];

  const received = db.prepare(`
    SELECT rr.*, u.name as from_name, u.avatar as from_avatar, tu.name as to_name, tu.avatar as to_avatar
    FROM relationship_requests rr
    JOIN users u  ON rr.from_user_id = u.id
    JOIN users tu ON rr.to_user_id = tu.id
    WHERE (rr.to_user_id = ? OR rr.to_user_id IN (${MANAGED_BY_ME}))
      AND rr.status = 'pending'
      AND ${LIVE_REQUEST}
    ORDER BY rr.created_at DESC
  `).all(...mine);

  const sent = db.prepare(`
    SELECT rr.*, u.name as to_name, u.avatar as to_avatar, fu.name as from_name
    FROM relationship_requests rr
    JOIN users u  ON rr.to_user_id = u.id
    JOIN users fu ON rr.from_user_id = fu.id
    WHERE (rr.from_user_id = ? OR rr.from_user_id IN (${MANAGED_BY_ME}))
      AND rr.status = 'pending'
      AND ${LIVE_REQUEST}
    ORDER BY rr.created_at DESC
  `).all(...mine);

  res.json({ received, sent });
}));

// PUT /family/requests/:id/accept — chấp nhận yêu cầu
router.put('/requests/:id/accept', requireFamily, inFamily((req, res): void => {
  const fid = req.familyId;
  const rq = liveRequest(fid, req.params.id);
  if (!rq) { res.status(404).json({ error: 'Không tìm thấy yêu cầu' }); return; }
  if (!canAnswerRequest(req, rq.to_user_id)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  if (rq.status !== 'pending') { res.status(400).json({ error: 'Yêu cầu đã được xử lý' }); return; }

  const reverse: string = rq.reverse_type ?? DIRECT_REVERSE[rq.relation_type] ?? rq.relation_type;
  const fromProfile = getProfileRef(fid, rq.from_user_id);
  const toProfile = getProfileRef(fid, rq.to_user_id);
  // Tên trong thông báo là tên người được hỏi (hồ sơ nhận), không phải người bấm chấp nhận hộ
  const toName = toProfile?.name ?? 'Ai đó';

  const deleteRel = db.prepare(
    'DELETE FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ?'
  );
  // Báo cho người gửi, và cho người đang thay mặt nếu bên gửi là hồ sơ chưa có đăng nhập
  const notify = new Set<string>([rq.from_user_id]);
  const fromManager = fromProfile ? managerOf(fid, fromProfile) : null;
  if (fromManager) notify.add(fromManager);
  // Bản ghi thông báo vừa tạo, phát qua socket SAU khi transaction xong. Phát nguyên bản ghi
  // (id, tiêu đề, nội dung, thời gian) — chuông thông báo chèn thẳng object nhận được.
  const created: NotificationRow[] = [];
  const closeRequest = (title: string, body: string) => {
    db.prepare('UPDATE relationship_requests SET status = ? WHERE id = ?').run('cancelled', rq.id);
    for (const recipient of notify) {
      created.push(createNotification(fid, recipient, 'relation_request_closed', title, body, { request_id: rq.id }));
    }
  };

  const outcome = db.transaction((): 'accepted' | 'stale' | 'ambiguous' | 'gone' => {
    // Giành quyền xử lý yêu cầu: hai người (người nhận và admin) cùng bấm thì chỉ một lần được ghi
    const claimed = db.prepare(
      `UPDATE relationship_requests SET status = 'accepted' WHERE id = ? AND family_id = ? AND status = 'pending'`
    ).run(rq.id, fid).changes;
    if (claimed !== 1) return 'gone';
    if (rq.replaces_type) {
      // Yêu cầu đổi loại quan hệ: bỏ cặp dòng cũ rồi mới ghi cặp mới.
      const stillThere = db.prepare(
        'SELECT 1 FROM relationships WHERE family_id = ? AND user_id = ? AND related_user_id = ? AND relation_type = ?'
      ).get(fid, rq.from_user_id, rq.to_user_id, rq.replaces_type);
      if (!stillThere) {
        // Quan hệ cần đổi đã bị xoá hoặc đã đổi sang loại khác từ lúc gửi yêu cầu: không ghi
        // gì cả (ghi là làm sống lại quan hệ đã xoá). Đóng yêu cầu và báo cho bên gửi.
        closeRequest(
          'Yêu cầu đổi quan hệ đã bị đóng',
          `Yêu cầu đổi quan hệ với ${toName} thành "${rq.relation_type}" không còn áp dụng được vì quan hệ "${rq.replaces_type}" đã bị xoá hoặc đã đổi sang loại khác. Hãy gửi lại nếu vẫn cần.`,
        );
        return 'stale';
      }
      const paired = findPairedReverse(fid, rq.to_user_id, rq.from_user_id, rq.replaces_type);
      if (paired.ambiguous) {
        // Quan hệ vẫn còn nhưng không xác định được dòng chiều ngược của nó: đổi là để hai
        // chiều lệch nhau. Gửi lại yêu cầu cũng sẽ vướng đúng chỗ này, nên phải nói rõ cách gỡ.
        closeRequest(
          'Yêu cầu đổi quan hệ không thực hiện được',
          `Không đổi được quan hệ với ${toName} thành "${rq.relation_type}": hai người có nhiều quan hệ và không xác định được dòng chiều ngược của quan hệ "${rq.replaces_type}". Hãy xoá quan hệ đó rồi khai lại.`,
        );
        return 'ambiguous';
      }
      deleteRel.run(fid, rq.from_user_id, rq.to_user_id, rq.replaces_type);
      if (paired.type) deleteRel.run(fid, rq.to_user_id, rq.from_user_id, paired.type);
    }
    insertRelationPair(fid, rq.from_user_id, rq.to_user_id, rq.relation_type, reverse);
    for (const recipient of notify) {
      const whose = recipient === rq.from_user_id ? 'bạn' : (fromProfile?.name ?? 'hồ sơ bạn quản lý');
      created.push(createNotification(
        fid, recipient, 'relation_accepted',
        `${toName} đã chấp nhận quan hệ`,
        `${toName} xác nhận là ${rq.relation_type} của ${whose}`,
        { relation_type: rq.relation_type },
      ));
    }
    return 'accepted';
  }).immediate();
  for (const n of created) emitToMember(fid, n.user_id, 'notification', n);

  if (outcome === 'gone') { res.status(400).json({ error: 'Yêu cầu đã được xử lý' }); return; }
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
  emitToFamily(fid, 'family:updated');
  res.json({ ok: true });
}));

// PUT /family/requests/:id/reject — từ chối yêu cầu
router.put('/requests/:id/reject', requireFamily, inFamily((req, res): void => {
  const rq = liveRequest(req.familyId, req.params.id);
  if (!rq) { res.status(404).json({ error: 'Không tìm thấy yêu cầu' }); return; }
  if (!canAnswerRequest(req, rq.to_user_id)) {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  const rejected = db.prepare(
    `UPDATE relationship_requests SET status = 'rejected' WHERE id = ? AND family_id = ? AND status = 'pending'`
  ).run(rq.id, req.familyId).changes;
  if (rejected !== 1) { res.status(400).json({ error: 'Yêu cầu đã được xử lý' }); return; }
  res.json({ ok: true });
}));

// ── Managed child accounts ────────────────────────────────────────────────────

/**
 * Tạo hồ sơ người thân TRONG gia đình đang mở: tài khoản mới, tư cách thành viên + node của gia
 * đình này, và cặp quan hệ với người tạo — tất cả trong một transaction. Hồ sơ thuộc gia đình nơi
 * nó được tạo; người tạo có ở gia đình khác thì hồ sơ cũng không theo sang đó.
 */
const createRelative = db.transaction((p: {
  familyId: string; creatorId: string; id: string; name: string; email: string; passwordHash: string;
  dateOfBirth: string | null; gender: string | null; passwordSetByOther: 0 | 1;
  relationType: string; reverseType: string;
}): void => {
  db.prepare(`
    INSERT INTO users (id, name, email, password, role, date_of_birth, gender, managed_by, password_set_by_other)
    VALUES (?, ?, ?, ?, 'member', ?, ?, ?, ?)
  `).run(p.id, p.name, p.email, p.passwordHash, p.dateOfBirth, p.gender, p.creatorId, p.passwordSetByOther);
  addFamilyMember(p.familyId, p.id);
  db.prepare('UPDATE users SET last_family_id = ? WHERE id = ?').run(p.familyId, p.id);
  insertRelationPair(p.familyId, p.creatorId, p.id, p.relationType, p.reverseType);
});

// POST /family/children — cha/mẹ tạo tài khoản cho con chưa có tài khoản
router.post('/children', requireFamily, inFamily((req, res): void => {
  const { name, date_of_birth } = (req.body ?? {}) as { name?: unknown; date_of_birth?: unknown };
  const relationType = parseRelationType(req.body?.relation_type);
  if (typeof name !== 'string' || !name.trim() || !relationType) {
    res.status(400).json({ error: 'Thiếu tên hoặc loại quan hệ' }); return;
  }
  if (date_of_birth != null && typeof date_of_birth !== 'string') {
    res.status(400).json({ error: 'Dữ liệu không hợp lệ' }); return;
  }
  const childId = uuidv4();
  const reverseMap: Record<string, string> = {
    'con trai': 'cha/mẹ', 'con gái': 'cha/mẹ', 'con': 'cha/mẹ',
    'con nuôi': 'cha/mẹ nuôi', 'con trai nuôi': 'cha/mẹ nuôi', 'con gái nuôi': 'cha/mẹ nuôi',
  };
  createRelative({
    familyId: req.familyId, creatorId: req.userId, id: childId, name: name.trim(),
    email: managedEmail(childId), passwordHash: `__managed__${childId}`,
    dateOfBirth: date_of_birth ?? null, gender: null, passwordSetByOther: 0,
    relationType, reverseType: reverseMap[relationType] ?? 'cha/mẹ',
  });

  emitToFamily(req.familyId, 'family:updated');
  res.status(201).json({ ok: true, child_id: childId });
}));

// ── Tạo tài khoản cho người thân ─────────────────────────────────────────────

// POST /family/relatives — tạo tài khoản cho người thân bất kỳ.
// Có email + password → tài khoản đăng nhập được ngay; không có → hồ sơ được quản lý
// (giống /children) và có thể cấp đăng nhập sau qua PUT /relatives/:userId/credentials.
router.post('/relatives', requireFamily, inFamily(async (req, res): Promise<void> => {
  const { name, date_of_birth, gender, email, password } = (req.body ?? {}) as {
    name?: unknown; date_of_birth?: unknown; gender?: unknown; email?: unknown; password?: unknown;
  };
  const relationType = parseRelationType(req.body?.relation_type);
  if (typeof name !== 'string' || !name.trim() || !relationType) {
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

  createRelative({
    familyId: req.familyId, creatorId: req.userId, id: relativeId, name: name.trim(),
    email: finalEmail, passwordHash,
    dateOfBirth: date_of_birth ?? null, gender: gender ?? null,
    passwordSetByOther: email ? 1 : 0, // mật khẩu do người tạo đặt: nhắc chủ tài khoản đổi sau khi đăng nhập
    relationType, reverseType: REVERSE[relationType] ?? relationType,
  });

  emitToFamily(req.familyId, 'family:updated');
  res.status(201).json({ ok: true, user_id: relativeId, can_login: !!email });
}));

// PUT /family/relatives/:userId/credentials — cấp email + mật khẩu cho hồ sơ được quản lý của
// gia đình đang mở (chỉ người tạo hoặc admin gia đình; không dùng được để đổi mật khẩu tài khoản thật).
router.put('/relatives/:userId/credentials', requireFamily, inFamily(async (req, res): Promise<void> => {
  const target = getProfileRef(req.familyId, req.params.userId);
  if (!target) { res.status(404).json({ error: 'Không tìm thấy người dùng' }); return; }
  if (target.managed_by !== req.userId && req.familyRole !== 'admin') {
    res.status(403).json({ error: 'Không có quyền' }); return;
  }
  if (!isManagedEmail(target.email)) {
    res.status(400).json({ error: 'Tài khoản này đã có thông tin đăng nhập' }); return;
  }

  const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };
  if (typeof email !== 'string' || !EMAIL_RE.test(email) || isManagedEmail(email)) {
    res.status(400).json({ error: 'Email không hợp lệ' }); return;
  }
  if (typeof password !== 'string' || password.length < 8) {
    res.status(400).json({ error: 'Mật khẩu phải có ít nhất 8 ký tự' }); return;
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) { res.status(409).json({ error: 'Email đã được sử dụng' }); return; }

  const hashed = await bcrypt.hash(password, 10);
  // Chỉ ghi khi hồ sơ VẪN chưa có đăng nhập và vẫn ở gia đình này: lúc chờ băm mật khẩu, yêu cầu
  // khác có thể đã cấp đăng nhập cho nó (ghi đè là chiếm tài khoản của người vừa nhận).
  // Quyền của NGƯỜI THAO TÁC cũng kiểm lại, cùng transaction với lệnh ghi: trong lúc chờ băm họ
  // có thể đã bị hạ quyền hoặc bị gỡ khỏi gia đình, và hồ sơ có thể đã đổi người quản lý.
  const outcome = db.transaction((): 'forbidden' | number => {
    const current = getProfileRef(req.familyId, target.id);
    const role = roleInFamily(req.familyId, req.userId);
    if (!role || !current || (current.managed_by !== req.userId && role !== 'admin')) return 'forbidden';
    return db.prepare(
      `UPDATE users SET email = ?, password = ?, password_set_by_other = 1
       WHERE id = ? AND email LIKE '%' || ?
         AND EXISTS (SELECT 1 FROM family_members m WHERE m.family_id = ? AND m.user_id = users.id)`
    ).run(email, hashed, target.id, MANAGED_EMAIL_SUFFIX, req.familyId).changes;
  }).immediate();
  if (outcome === 'forbidden') { res.status(403).json({ error: 'Không có quyền' }); return; }
  const updated = outcome;
  if (updated !== 1) { res.status(409).json({ error: 'Tài khoản này vừa được cấp thông tin đăng nhập' }); return; }
  // Cây đang mở ở các tab khác phải tải lại để biết hồ sơ này đã có đăng nhập riêng (has_login)
  emitToFamily(req.familyId, 'family:updated');
  res.json({ ok: true });
}));

router.put('/nodes/:id/generation', requireFamily, inFamily((req, res): void => {
  if (refuseNodeEdit(req, res)) return;
  const { generation, parent_node_id, spouse_node_id } = req.body ?? {};
  if (generation != null && (typeof generation !== 'number' || !Number.isInteger(generation))) {
    res.status(400).json({ error: 'Thế hệ không hợp lệ' }); return;
  }
  // Node cha / node vợ chồng do client gửi lên phải là node của CHÍNH gia đình này
  for (const linked of [parent_node_id, spouse_node_id]) {
    if (linked == null) continue;
    if (!nodeInFamily(req.familyId, linked)) { res.status(404).json({ error: 'Không tìm thấy' }); return; }
  }
  db.prepare(
    `UPDATE family_nodes
     SET generation = COALESCE(?, generation), parent_node_id = COALESCE(?, parent_node_id), spouse_node_id = COALESCE(?, spouse_node_id)
     WHERE id = ? AND family_id = ?`
  ).run(generation ?? null, parent_node_id ?? null, spouse_node_id ?? null, req.params.id, req.familyId);
  res.json({ ok: true });
}));

export default router;

/**
 * Chiều ngược của mỗi loại quan hệ:
 * nếu B là <X> của A thì A là <REVERSE[X]> của B.
 */
export const REVERSE: Record<string, string> = {
  'cha': 'con', 'mẹ': 'con', 'cha/mẹ': 'con', 'cha nuôi': 'con nuôi', 'mẹ nuôi': 'con nuôi',
  'con': 'cha/mẹ', 'con trai': 'cha/mẹ', 'con gái': 'cha/mẹ',
  'con nuôi': 'cha/mẹ', 'con trai nuôi': 'cha/mẹ', 'con gái nuôi': 'cha/mẹ',
  'vợ': 'chồng', 'chồng': 'vợ',
  'anh': 'em', 'chị': 'em', 'em': 'anh', 'em trai': 'anh', 'em gái': 'chị',
  'anh nuôi': 'em nuôi', 'chị nuôi': 'em nuôi', 'em nuôi': 'anh nuôi',
  'em trai nuôi': 'anh nuôi', 'em gái nuôi': 'chị nuôi',
  'ông': 'cháu', 'bà': 'cháu',
  'cháu': 'ông', 'cháu trai': 'ông', 'cháu gái': 'bà',
  'rể': 'bố vợ', 'dâu': 'bố chồng',
  'bố vợ': 'rể', 'mẹ vợ': 'rể', 'bố chồng': 'dâu', 'mẹ chồng': 'dâu',
  'anh rể': 'em dâu', 'em rể': 'chị dâu', 'chị dâu': 'em rể', 'em dâu': 'anh rể',
  'bác': 'cháu', 'chú': 'cháu', 'thím': 'cháu', 'cô': 'cháu',
  'dì': 'cháu', 'cậu': 'cháu', 'dượng': 'cháu', 'mợ': 'cháu',
  'anh họ': 'em họ', 'chị họ': 'em họ', 'em họ': 'anh họ',
};

/** Email nội bộ đánh dấu tài khoản được quản lý (chưa thể tự đăng nhập). */
export const MANAGED_EMAIL_SUFFIX = '@family.internal';

export function managedEmail(userId: string): string {
  return `managed_${userId}${MANAGED_EMAIL_SUFFIX}`;
}

/**
 * Email nội bộ của hồ sơ chưa có đăng nhập. Hậu tố này là dấu hiệu "người tạo còn thay mặt
 * hồ sơ", nên KHÔNG được nhận nó từ người dùng ở bất kỳ chỗ nào nhập email (đăng ký, cấp
 * đăng nhập, OAuth) — so sánh không phân biệt hoa thường.
 */
export function isManagedEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith(MANAGED_EMAIL_SUFFIX);
}

// Dòng quan hệ `(user_id=U, related_user_id=R, relation_type=T)` nghĩa là "R là T của U".
// Ba tập này phải khớp với client/src/lib/familyLayout.ts.
const CHILD_TYPES  = new Set(['con trai', 'con gái', 'con', 'con trai nuôi', 'con gái nuôi', 'con nuôi']);
const PARENT_TYPES = new Set(['cha/mẹ', 'cha', 'mẹ', 'cha nuôi', 'mẹ nuôi']);
const SPOUSE_TYPES = new Set(['vợ', 'chồng']);

/**
 * Tập người thuộc một nhánh: người gốc, mọi hậu duệ (đệ quy qua con) và vợ/chồng
 * của họ. Không kéo theo tổ tiên, anh chị em của gốc hay họ hàng bên vợ/chồng —
 * cùng quy tắc với `filterSubtree` ở client, để link chia sẻ nhánh chỉ lộ đúng
 * phần người tạo đã thấy.
 */
export function branchUserIds(
  rootUserId: string,
  edges: { user_id: string; related_user_id: string; relation_type: string }[],
): Set<string> {
  const childrenOf = new Map<string, Set<string>>();
  const spousesOf  = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => {
    let set = m.get(k);
    if (!set) { set = new Set(); m.set(k, set); }
    set.add(v);
  };
  for (const e of edges) {
    if (CHILD_TYPES.has(e.relation_type)) add(childrenOf, e.user_id, e.related_user_id);
    else if (PARENT_TYPES.has(e.relation_type)) add(childrenOf, e.related_user_id, e.user_id);
    else if (SPOUSE_TYPES.has(e.relation_type)) add(spousesOf, e.user_id, e.related_user_id);
  }

  const descendants = new Set<string>([rootUserId]);
  const queue = [rootUserId];
  while (queue.length) {
    const uid = queue.shift()!;
    for (const child of childrenOf.get(uid) ?? []) {
      if (!descendants.has(child)) { descendants.add(child); queue.push(child); }
    }
  }

  const included = new Set(descendants);
  for (const uid of descendants) {
    for (const spouse of spousesOf.get(uid) ?? []) included.add(spouse);
  }
  return included;
}

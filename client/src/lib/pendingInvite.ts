/**
 * Mã mời gửi từ trang /join sang trang /auth/callback khi người dùng chọn đăng nhập bằng
 * Google/Facebook (trình duyệt rời khỏi ứng dụng nên không giữ được trong bộ nhớ).
 *
 * Mã chỉ có ý nghĩa cho đúng lần đăng nhập đó, nên:
 *  - lưu kèm thời điểm và chỉ dùng trong PENDING_INVITE_TTL_MS: người bấm Google rồi bỏ dở không
 *    để lại mã cho người đăng nhập sau trên cùng máy;
 *  - lấy ra là xoá luôn (takePendingInvite);
 *  - khoá cũ `pending_invite` (bản trước lưu ngay khi mở trang /join, không có thời hạn) bị xoá
 *    và không bao giờ được dùng.
 */
const KEY = 'giapha_pending_invite';
const LEGACY_KEY = 'pending_invite';
export const PENDING_INVITE_TTL_MS = 15 * 60 * 1000;

export function savePendingInvite(token: string): void {
  localStorage.removeItem(LEGACY_KEY);
  localStorage.setItem(KEY, JSON.stringify({ token, at: Date.now() }));
}

export function clearPendingInvite(): void {
  localStorage.removeItem(LEGACY_KEY);
  localStorage.removeItem(KEY);
}

/** Lấy mã mời còn hạn (và xoá nó); null nếu không có, đã quá hạn hoặc dữ liệu không đúng dạng. */
export function takePendingInvite(): string | null {
  const raw = localStorage.getItem(KEY);
  clearPendingInvite();
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as { token?: unknown; at?: unknown };
    if (typeof saved.token !== 'string' || !saved.token || typeof saved.at !== 'number') return null;
    const age = Date.now() - saved.at;
    return age >= 0 && age <= PENDING_INVITE_TTL_MS ? saved.token : null;
  } catch {
    return null; // dữ liệu hỏng: coi như không có mã mời, người dùng vẫn mở lại link mời được
  }
}

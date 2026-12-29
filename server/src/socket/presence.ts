import type { Socket } from 'socket.io';
import { onSafe } from '../lib/safe';
import { emitToFamily } from './rooms';
import { bindSocketFamily } from './session';

/**
 * @deprecated Danh sách trực tuyến TOÀN MÁY CHỦ, index.ts còn dùng (phát `user-online` cho mọi
 * socket) cho tới khi đổi sang `registerPresence` bên dưới. Không dùng ở chỗ mới.
 */
export const onlineUsers = new Map<string, Set<string>>();

/**
 * Trạng thái trực tuyến THEO GIA ĐÌNH: gia đình → người → các socket của người đó đang mở gia đình
 * ấy. Một người có thể nối từ nhiều tab / máy, nên chỉ coi là rời khi socket cuối cùng (của gia
 * đình đó) ngắt. Người ở cả A và B đang mở A thì chỉ "trực tuyến" với A.
 */
const onlineByFamily = new Map<string, Map<string, Set<string>>>();

/** Những người đang trực tuyến trong một gia đình. */
export function onlineIn(familyId: string): string[] {
  return [...(onlineByFamily.get(familyId)?.keys() ?? [])];
}

/**
 * Ghi nhận socket này trực tuyến trong gia đình nó đang mở, báo cho đúng gia đình đó, và gửi cho
 * socket danh sách người đang trực tuyến của gia đình đó. Socket không mở gia đình nào thì không
 * thấy ai và không ai thấy nó.
 */
export function registerPresence(socket: Socket, userId: string): void {
  const familyId = bindSocketFamily(socket, userId);
  if (!familyId) { socket.emit('online-users', []); return; }

  let family = onlineByFamily.get(familyId);
  if (!family) { family = new Map(); onlineByFamily.set(familyId, family); }
  const sockets = family.get(userId) ?? new Set<string>();
  const wasOffline = sockets.size === 0;
  sockets.add(socket.id);
  family.set(userId, sockets);

  if (wasOffline) emitToFamily(familyId, 'user-online', userId);
  socket.emit('online-users', onlineIn(familyId));

  onSafe(socket, 'disconnect', () => {
    const members = onlineByFamily.get(familyId);
    const mine = members?.get(userId);
    if (!members || !mine) return;
    mine.delete(socket.id);
    if (mine.size > 0) return;
    members.delete(userId);
    if (members.size === 0) onlineByFamily.delete(familyId);
    emitToFamily(familyId, 'user-offline', userId);
  });
}

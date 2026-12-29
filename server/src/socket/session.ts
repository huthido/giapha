import type { Socket } from 'socket.io';
import { familySessionFromToken } from '../middleware/auth';
import { conversationFor, memberInFamily } from '../lib/scope';
import { familyRoom, memberRoom } from './rooms';

/**
 * Gia đình mà một socket đang mở. Lấy MỘT LẦN từ token lúc bắt tay (cùng token với REST, nên
 * socket luôn theo đúng gia đình client đang hiển thị) rồi giữ suốt đời socket: đổi gia đình là
 * client nhận token mới và nối socket mới.
 *
 * Tư cách thành viên thì kiểm lại ở MỖI sự kiện (`activeFamily`), như REST kiểm ở mỗi yêu cầu:
 * người vừa bị gỡ khỏi gia đình không làm được gì nữa trên socket đang mở.
 */
const BOUND = Symbol('gia đình của socket');
type BoundSocket = Socket & { [BOUND]?: { familyId: string | null } };

/**
 * Gắn socket với gia đình trong token của nó và cho socket vào các phòng của gia đình đó. Gọi
 * nhiều lần cũng chỉ làm một lần. Trả về id gia đình, null nếu token không mở gia đình nào.
 */
export function bindSocketFamily(socket: Socket, userId: string): string | null {
  const bound = socket as BoundSocket;
  const existing = bound[BOUND];
  if (existing) return existing.familyId;

  const token = socket.handshake.auth?.token;
  const session = typeof token === 'string' ? familySessionFromToken(token) : null;
  // Token phải là của chính người mà index.ts đã xác thực cho socket này
  const familyId = session && session.userId === userId ? session.familyId : null;
  bound[BOUND] = { familyId };
  if (familyId) {
    socket.join(familyRoom(familyId));
    socket.join(memberRoom(familyId, userId));
  }
  return familyId;
}

/** Gia đình socket đang mở, CHỈ khi người đó vẫn còn là thành viên; null nếu không. */
export function activeFamily(socket: Socket, userId: string): string | null {
  const familyId = bindSocketFamily(socket, userId);
  return familyId && memberInFamily(familyId, userId) ? familyId : null;
}

/**
 * Hội thoại `convId` có mở được cho `userId` trên socket này không: hội thoại thuộc gia đình
 * socket đang mở, người đó ở trong hội thoại và còn là thành viên gia đình. Trả về id gia đình
 * (để phát sự kiện đúng phòng) hoặc null.
 */
export function conversationFamily(socket: Socket, userId: string, convId: unknown): string | null {
  const familyId = activeFamily(socket, userId);
  return familyId && conversationFor(familyId, userId, convId) ? familyId : null;
}

import type { Server } from 'socket.io';

/**
 * Phòng socket THEO GIA ĐÌNH, và là NƠI DUY NHẤT route được phát sự kiện. Mọi sự kiện máy chủ phát
 * ra đi qua `emitToFamily` / `emitToMember`: không có đường nào phát cho "mọi người đang kết nối"
 * (`io.emit`) hay cho một người ở MỌI gia đình của họ.
 *
 * Mỗi socket mở đúng một gia đình (gia đình ghi trong token lúc bắt tay) và vào hai phòng của gia
 * đình đó. Người ở cả A và B đang mở A thì không nhận được gì của B: thông báo, tin nhắn, cuộc
 * gọi, trạng thái trực tuyến của B chỉ tới các socket đang mở B.
 */

let io: Server | null = null;

/** Gắn máy chủ socket.io lúc khởi động. Trước đó (và trong các phép thử không có socket) mọi lần phát đều bỏ qua. */
export function bindIO(server: Server): void { io = server; }

/** Mọi socket đang mở gia đình này. */
export const familyRoom = (familyId: string): string => `fam:${familyId}`;

/** Các socket của MỘT người đang mở gia đình này. */
export const memberRoom = (familyId: string, userId: string): string => `fam:${familyId}:user:${userId}`;

/**
 * Mọi socket của một người, bất kể đang mở gia đình nào. CHỈ dùng để ngắt kết nối (đổi mật khẩu,
 * bị xoá tài khoản); không phát sự kiện mang dữ liệu vào phòng này.
 */
export const accountRoom = (userId: string): string => `user:${userId}`;

/** Phát cho mọi người đang mở gia đình này. */
export function emitToFamily(familyId: string, event: string, payload?: unknown): void {
  if (!io) return;
  if (payload === undefined) io.to(familyRoom(familyId)).emit(event);
  else io.to(familyRoom(familyId)).emit(event, payload);
}

/** Phát cho một người, chỉ tới các socket của họ đang mở gia đình này. */
export function emitToMember(familyId: string, userId: string, event: string, payload?: unknown): void {
  if (!io) return;
  if (payload === undefined) io.to(memberRoom(familyId, userId)).emit(event);
  else io.to(memberRoom(familyId, userId)).emit(event, payload);
}

/** Ngắt mọi socket đang mở gia đình này (gia đình vừa bị xoá). */
export function disconnectFamily(familyId: string): void {
  io?.in(familyRoom(familyId)).disconnectSockets(true);
}

/** Ngắt MỌI socket của một tài khoản (đổi / đặt lại mật khẩu, xoá tài khoản, bị gỡ khỏi một gia đình). */
export function disconnectAccount(userId: string): void {
  io?.in(accountRoom(userId)).disconnectSockets(true);
}

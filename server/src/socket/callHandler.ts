import { Server, Socket } from 'socket.io';
import db from '../db/database';
import { onSafe } from '../lib/safe';
import { conversationFor } from '../lib/scope';
import { bindIO, emitToMember } from './rooms';
import { activeFamily, bindSocketFamily, conversationFamily } from './session';

/**
 * Cuộc gọi, THEO GIA ĐÌNH: chỉ gọi được người cùng ở trong một hội thoại của gia đình mà socket
 * đang mở, và chuông / tín hiệu chỉ tới các socket của người kia đang mở CHÍNH gia đình đó
 * (`emitToMember`). Người ở cả A và B đang mở A thì người của B không gọi được họ.
 */

/** convId → gia đình của hội thoại + những người đang ở trong cuộc gọi của hội thoại đó. */
const activeRooms = new Map<string, { familyId: string; users: Set<string> }>();

/**
 * Cuộc gọi đang đổ chuông: `${người gọi}|${người nhận}` → hội thoại + thời điểm.
 * Server chỉ chuyển `call-accepted` / `call-declined` khi đúng là có cuộc gọi
 * đang chờ giữa hai người — không cho ai tự "chấp nhận" một cuộc gọi không tồn tại.
 */
const ringing = new Map<string, { convId: string; familyId: string; at: number }>();
const RING_TTL_MS = 90_000;

const ringKey = (caller: string, callee: string) => `${caller}|${callee}`;

/** Cuộc gọi đang đổ chuông từ `caller` tới `callee` TRONG gia đình `familyId`; null nếu không có. */
function getRing(familyId: string, caller: string, callee: string): string | null {
  const key = ringKey(caller, callee);
  const ring = ringing.get(key);
  if (!ring) return null;
  if (Date.now() - ring.at > RING_TTL_MS) { ringing.delete(key); return null; }
  return ring.familyId === familyId ? ring.convId : null;
}

function purgeExpiredRings() {
  const now = Date.now();
  for (const [key, ring] of ringing) {
    if (now - ring.at > RING_TTL_MS) ringing.delete(key);
  }
}

/** Hai người có đang ở chung một cuộc gọi của gia đình này không. */
function inSameCall(familyId: string, a: string, b: string): boolean {
  for (const room of activeRooms.values()) {
    if (room.familyId === familyId && room.users.has(a) && room.users.has(b)) return true;
  }
  return false;
}

function leaveRoom(convId: string, userId: string) {
  const room = activeRooms.get(convId);
  if (!room) return;
  room.users.delete(userId);
  if (room.users.size === 0) activeRooms.delete(convId);
}

export function registerCallHandlers(io: Server, socket: Socket, userId: string) {
  bindIO(io);
  bindSocketFamily(socket, userId);

  onSafe(socket, 'call-user', (data: { to?: unknown; convId?: unknown; type?: unknown } | undefined) => {
    const to = data?.to;
    const convId = data?.convId;
    if (typeof to !== 'string' || to === userId) return;
    // Chỉ gọi được người cùng nằm trong chính hội thoại này, của gia đình socket đang mở.
    const familyId = conversationFamily(socket, userId, convId);
    if (!familyId || typeof convId !== 'string' || !conversationFor(familyId, to, convId)) {
      // Không im lặng: máy người gọi đã bật micro/camera và sẽ chờ hết giờ đổ chuông rồi báo "không
      // ai bắt máy". Một câu trả lời duy nhất cho MỌI lý do từ chối (người kia đã rời gia đình,
      // không chung hội thoại, thuộc gia đình khác, id không tồn tại) để không lộ gì về gia đình khác.
      console.warn(`[call] từ chối call-user (${userId} → ${to}): không gọi được trong hội thoại này`);
      socket.emit('call-ended', { from: to, reason: 'unavailable' });
      return;
    }
    const type = data?.type === 'audio' ? 'audio' : 'video';

    purgeExpiredRings();
    ringing.set(ringKey(userId, to), { convId, familyId, at: Date.now() });

    const callerInfo = db.prepare('SELECT id, name, avatar FROM users WHERE id = ?').get(userId);
    emitToMember(familyId, to, 'incoming-call', { from: userId, caller: callerInfo, convId, type });
  });

  onSafe(socket, 'call-accepted', (data: { to?: unknown; convId?: unknown } | undefined) => {
    const to = data?.to;
    if (typeof to !== 'string') return;
    const familyId = activeFamily(socket, userId);
    if (!familyId) return;
    // `to` phải là người đang gọi mình, đúng hội thoại đó, trong gia đình socket này đang mở.
    const convId = getRing(familyId, to, userId);
    if (!convId || convId !== data?.convId) {
      // Cuộc gọi đã hết hạn đổ chuông (hoặc server vừa khởi động lại). Không được im lặng:
      // máy người bấm nghe đã bật camera/micro và sẽ ngồi chờ mãi. Báo cho chính họ để
      // client kết thúc cuộc gọi. Bỏ qua nếu hai người đã nối máy (gói tin phát lại).
      if (!inSameCall(familyId, userId, to)) {
        console.warn(`[call] call-accepted không khớp cuộc gọi đang đổ chuông (${userId} → ${to})`);
        socket.emit('call-ended', { from: to, reason: 'expired' });
      }
      return;
    }
    ringing.delete(ringKey(to, userId));
    emitToMember(familyId, to, 'call-accepted', { from: userId, convId });
  });

  onSafe(socket, 'call-declined', (data: { to?: unknown } | undefined) => {
    const to = data?.to;
    if (typeof to !== 'string') return;
    const familyId = activeFamily(socket, userId);
    if (!familyId || !getRing(familyId, to, userId)) return;
    ringing.delete(ringKey(to, userId));
    emitToMember(familyId, to, 'call-declined', { from: userId });
  });

  onSafe(socket, 'call-ended', (data: { to?: unknown; convId?: unknown } | undefined) => {
    const to = data?.to;
    const convId = data?.convId;
    if (typeof to === 'string') {
      const familyId = activeFamily(socket, userId);
      if (!familyId) return;
      // Người gọi huỷ trước khi bên kia bắt máy, hoặc một bên cúp máy.
      const wasRinging = getRing(familyId, userId, to) !== null && ringing.delete(ringKey(userId, to));
      const sharesConv = !!conversationFor(familyId, userId, convId) && !!conversationFor(familyId, to, convId);
      if (wasRinging || sharesConv) {
        emitToMember(familyId, to, 'call-ended', { from: userId });
      }
    }
    // Việc rời phòng gọi do `leave-call-room` đảm nhiệm (nó còn báo cho những người ở lại).
  });

  onSafe(socket, 'join-call-room', (convId: unknown) => {
    const familyId = conversationFamily(socket, userId, convId);
    if (!familyId || typeof convId !== 'string') return;
    socket.join(`call:${convId}`);
    let room = activeRooms.get(convId);
    if (!room) { room = { familyId, users: new Set() }; activeRooms.set(convId, room); }
    room.users.add(userId);
    const others = [...room.users].filter(id => id !== userId);
    socket.emit('room-users', { convId, users: others });
    socket.to(`call:${convId}`).emit('user-joined-call', { userId, convId });
  });

  onSafe(socket, 'leave-call-room', (convId: unknown) => {
    if (typeof convId !== 'string') return;
    socket.leave(`call:${convId}`);
    if (!activeRooms.get(convId)?.users.has(userId)) return;
    leaveRoom(convId, userId);
    socket.to(`call:${convId}`).emit('user-left-call', { userId, convId });
  });

  // Tín hiệu WebRTC chỉ được chuyển giữa hai người đang ở chung một cuộc gọi của gia đình này.
  const relaySignal = (event: string, field: 'offer' | 'answer' | 'candidate') => {
    onSafe(socket, event, (data: Record<string, unknown> | undefined) => {
      const to = data?.to;
      const familyId = activeFamily(socket, userId);
      if (typeof to !== 'string' || !familyId || !inSameCall(familyId, userId, to)) return;
      emitToMember(familyId, to, event, { from: userId, [field]: data?.[field], convId: data?.convId });
    });
  };
  relaySignal('webrtc-offer', 'offer');
  relaySignal('webrtc-answer', 'answer');
  relaySignal('webrtc-ice-candidate', 'candidate');

  onSafe(socket, 'disconnecting', () => {
    for (const [convId, room] of activeRooms.entries()) {
      // Chỉ rời cuộc gọi mà CHÍNH socket này đang ở: cùng người đó có thể đang gọi từ một socket
      // khác (máy khác, hoặc gia đình khác).
      if (room.users.has(userId) && socket.rooms.has(`call:${convId}`)) {
        room.users.delete(userId);
        socket.to(`call:${convId}`).emit('user-left-call', { userId, convId });
        if (room.users.size === 0) activeRooms.delete(convId);
      }
    }
  });
}

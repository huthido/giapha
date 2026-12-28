import { Server, Socket } from 'socket.io';
import db from '../db/database';
import { onSafe } from '../lib/safe';
import { isConversationMember } from './chatHandler';

/** convId → những người đang ở trong cuộc gọi của hội thoại đó. */
const activeRooms = new Map<string, Set<string>>();

/**
 * Cuộc gọi đang đổ chuông: `${người gọi}|${người nhận}` → hội thoại + thời điểm.
 * Server chỉ chuyển `call-accepted` / `call-declined` khi đúng là có cuộc gọi
 * đang chờ giữa hai người — không cho ai tự "chấp nhận" một cuộc gọi không tồn tại.
 */
const ringing = new Map<string, { convId: string; at: number }>();
const RING_TTL_MS = 90_000;

const ringKey = (caller: string, callee: string) => `${caller}|${callee}`;

function getRing(caller: string, callee: string): string | null {
  const key = ringKey(caller, callee);
  const ring = ringing.get(key);
  if (!ring) return null;
  if (Date.now() - ring.at > RING_TTL_MS) { ringing.delete(key); return null; }
  return ring.convId;
}

function purgeExpiredRings() {
  const now = Date.now();
  for (const [key, ring] of ringing) {
    if (now - ring.at > RING_TTL_MS) ringing.delete(key);
  }
}

/** Hai người có đang ở chung một cuộc gọi không. */
function inSameCall(a: string, b: string): boolean {
  for (const room of activeRooms.values()) {
    if (room.has(a) && room.has(b)) return true;
  }
  return false;
}

function leaveRoom(convId: string, userId: string) {
  const room = activeRooms.get(convId);
  if (!room) return;
  room.delete(userId);
  if (room.size === 0) activeRooms.delete(convId);
}

export function registerCallHandlers(io: Server, socket: Socket, userId: string) {
  onSafe(socket, 'call-user', (data: { to?: unknown; convId?: unknown; type?: unknown } | undefined) => {
    const to = data?.to;
    const convId = data?.convId;
    if (typeof to !== 'string' || to === userId) return;
    // Chỉ gọi được người cùng nằm trong chính hội thoại này.
    if (!isConversationMember(convId, userId) || !isConversationMember(convId, to)) return;
    const type = data?.type === 'audio' ? 'audio' : 'video';

    purgeExpiredRings();
    ringing.set(ringKey(userId, to), { convId, at: Date.now() });

    const callerInfo = db.prepare('SELECT id, name, avatar FROM users WHERE id = ?').get(userId);
    io.to(`user:${to}`).emit('incoming-call', { from: userId, caller: callerInfo, convId, type });
  });

  onSafe(socket, 'call-accepted', (data: { to?: unknown; convId?: unknown } | undefined) => {
    const to = data?.to;
    if (typeof to !== 'string') return;
    // `to` phải là người đang gọi mình, đúng hội thoại đó.
    const convId = getRing(to, userId);
    if (!convId || convId !== data?.convId) {
      // Cuộc gọi đã hết hạn đổ chuông (hoặc server vừa khởi động lại). Không được im lặng:
      // máy người bấm nghe đã bật camera/micro và sẽ ngồi chờ mãi. Báo cho chính họ để
      // client kết thúc cuộc gọi. Bỏ qua nếu hai người đã nối máy (gói tin phát lại).
      if (!inSameCall(userId, to)) {
        console.warn(`[call] call-accepted không khớp cuộc gọi đang đổ chuông (${userId} → ${to})`);
        socket.emit('call-ended', { from: to, reason: 'expired' });
      }
      return;
    }
    ringing.delete(ringKey(to, userId));
    io.to(`user:${to}`).emit('call-accepted', { from: userId, convId });
  });

  onSafe(socket, 'call-declined', (data: { to?: unknown } | undefined) => {
    const to = data?.to;
    if (typeof to !== 'string') return;
    if (!getRing(to, userId)) return;
    ringing.delete(ringKey(to, userId));
    io.to(`user:${to}`).emit('call-declined', { from: userId });
  });

  onSafe(socket, 'call-ended', (data: { to?: unknown; convId?: unknown } | undefined) => {
    const to = data?.to;
    const convId = data?.convId;
    if (typeof to === 'string') {
      // Người gọi huỷ trước khi bên kia bắt máy, hoặc một bên cúp máy.
      const wasRinging = ringing.delete(ringKey(userId, to));
      const sharesConv = isConversationMember(convId, userId) && isConversationMember(convId, to);
      if (wasRinging || sharesConv) {
        io.to(`user:${to}`).emit('call-ended', { from: userId });
      }
    }
    // Việc rời phòng gọi do `leave-call-room` đảm nhiệm (nó còn báo cho những người ở lại).
  });

  onSafe(socket, 'join-call-room', (convId: unknown) => {
    if (!isConversationMember(convId, userId)) return;
    socket.join(`call:${convId}`);
    if (!activeRooms.has(convId)) activeRooms.set(convId, new Set());
    activeRooms.get(convId)!.add(userId);
    const others = [...(activeRooms.get(convId) || [])].filter(id => id !== userId);
    socket.emit('room-users', { convId, users: others });
    socket.to(`call:${convId}`).emit('user-joined-call', { userId, convId });
  });

  onSafe(socket, 'leave-call-room', (convId: unknown) => {
    if (typeof convId !== 'string') return;
    socket.leave(`call:${convId}`);
    if (!activeRooms.get(convId)?.has(userId)) return;
    leaveRoom(convId, userId);
    socket.to(`call:${convId}`).emit('user-left-call', { userId, convId });
  });

  // Tín hiệu WebRTC chỉ được chuyển giữa hai người đang ở chung một cuộc gọi.
  const relaySignal = (event: string, field: 'offer' | 'answer' | 'candidate') => {
    onSafe(socket, event, (data: Record<string, unknown> | undefined) => {
      const to = data?.to;
      if (typeof to !== 'string' || !inSameCall(userId, to)) return;
      io.to(`user:${to}`).emit(event, { from: userId, [field]: data?.[field], convId: data?.convId });
    });
  };
  relaySignal('webrtc-offer', 'offer');
  relaySignal('webrtc-answer', 'answer');
  relaySignal('webrtc-ice-candidate', 'candidate');

  onSafe(socket, 'disconnecting', () => {
    for (const [convId, room] of activeRooms.entries()) {
      if (room.has(userId)) {
        room.delete(userId);
        socket.to(`call:${convId}`).emit('user-left-call', { userId, convId });
        if (room.size === 0) activeRooms.delete(convId);
      }
    }
  });
}

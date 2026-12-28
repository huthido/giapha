import { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { onSafe } from '../lib/safe';

export const MAX_MESSAGE_LENGTH = 10_000;

// Chống lưu trùng khi client gửi lại một tin mà nó chưa nhận được xác nhận (ack bị mất,
// mạng chập chờn): mỗi tin mang một `clientId`, server nhớ các id vừa lưu trong ít phút.
const CLIENT_ID_TTL_MS = 5 * 60_000;
const recentClientIds = new Map<string, number>();   // `${userId}:${clientId}` → thời điểm lưu

function rememberClientId(key: string) {
  const now = Date.now();
  // Map giữ thứ tự chèn nên các mục cũ nhất nằm đầu: dọn tới mục còn hạn thì dừng
  for (const [k, at] of recentClientIds) {
    if (now - at <= CLIENT_ID_TTL_MS) break;
    recentClientIds.delete(k);
  }
  recentClientIds.set(key, now);
}

export function isConversationMember(convId: unknown, userId: string): convId is string {
  if (typeof convId !== 'string' || !convId) return false;
  return !!db.prepare(
    'SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?'
  ).get(convId, userId);
}

export function registerChatHandlers(io: Server, socket: Socket, userId: string) {
  onSafe(socket, 'join-conversation', (convId: unknown) => {
    if (isConversationMember(convId, userId)) socket.join(`conv:${convId}`);
  });

  onSafe(socket, 'leave-conversation', (convId: unknown) => {
    if (typeof convId === 'string') socket.leave(`conv:${convId}`);
  });

  // Tham số cuối là ack của socket.io: người gửi luôn được báo tin đã lưu hay chưa,
  // để client không xoá ô nhập rồi im lặng làm mất tin nhắn.
  onSafe(socket, 'send-message', (data: {
    convId?: unknown;
    content?: unknown;
    clientId?: unknown;
  } | undefined, ack?: unknown) => {
    const reply = (result: { ok: true } | { ok: false; error: string }) => {
      if (typeof ack === 'function') ack(result);
    };

    const convId = data?.convId;
    if (!isConversationMember(convId, userId)) {
      reply({ ok: false, error: 'Bạn không còn ở trong hội thoại này' });
      return;
    }

    // Nội dung chỉ nhận chuỗi. Ảnh đính kèm đi qua REST (POST /conversations/:id/messages)
    // để server tự sinh URL — không nhận mảng `media` tuỳ ý từ client.
    const content = typeof data?.content === 'string' ? data.content.trim() : '';
    if (!content) {
      reply({ ok: false, error: 'Tin nhắn trống' });
      return;
    }
    // Từ chối thay vì cắt bớt: cắt là làm mất phần đuôi mà người gửi không hề biết
    if (content.length > MAX_MESSAGE_LENGTH) {
      reply({ ok: false, error: `Tin nhắn quá dài (tối đa ${MAX_MESSAGE_LENGTH} ký tự)` });
      return;
    }

    const clientKey = typeof data?.clientId === 'string' && data.clientId && data.clientId.length <= 64
      ? `${userId}:${data.clientId}`
      : null;
    const savedAt = clientKey ? recentClientIds.get(clientKey) : undefined;
    if (savedAt !== undefined && Date.now() - savedAt <= CLIENT_ID_TTL_MS) {
      // Tin này đã được lưu ở lần gửi trước; chỉ xác nhận lại, không lưu thêm bản nữa
      reply({ ok: true });
      return;
    }

    let message: unknown;
    try {
      const id = uuidv4();
      db.prepare(
        'INSERT INTO messages (id, conversation_id, sender_id, content, media, type, read_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, convId, userId, content, '[]', 'text', JSON.stringify([userId]));
      message = db.prepare(
        `SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
         FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.id = ?`
      ).get(id);
    } catch (err) {
      console.error('[chat] không lưu được tin nhắn:', err);
      reply({ ok: false, error: 'Không gửi được tin nhắn, vui lòng thử lại' });
      return;
    }

    if (clientKey) rememberClientId(clientKey);
    io.to(`conv:${convId}`).emit('new-message', message);
    reply({ ok: true });
  });

  onSafe(socket, 'typing', (data: { convId?: unknown } | undefined) => {
    const convId = data?.convId;
    if (!isConversationMember(convId, userId)) return;
    socket.to(`conv:${convId}`).emit('user-typing', { convId, userId });
  });

  onSafe(socket, 'stop-typing', (data: { convId?: unknown } | undefined) => {
    const convId = data?.convId;
    if (!isConversationMember(convId, userId)) return;
    socket.to(`conv:${convId}`).emit('user-stop-typing', { convId, userId });
  });

  onSafe(socket, 'mark-read', (convId: unknown) => {
    if (!isConversationMember(convId, userId)) return;
    db.prepare(
      `UPDATE messages SET read_by = json_insert(read_by, '$[#]', ?)
       WHERE conversation_id = ? AND NOT (read_by LIKE '%' || ? || '%') AND sender_id != ?`
    ).run(userId, convId, userId, userId);
    socket.to(`conv:${convId}`).emit('messages-read', { convId, userId });
  });
}

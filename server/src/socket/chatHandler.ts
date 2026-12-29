import { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { onSafe } from '../lib/safe';
import { bindIO } from './rooms';
import { bindSocketFamily, conversationFamily } from './session';
import { conversationFor, directPeerGone, PEER_GONE_MESSAGE } from '../lib/scope';

export const MAX_MESSAGE_LENGTH = 10_000;

// Chống lưu trùng khi client gửi lại một tin mà nó chưa nhận được xác nhận (ack bị mất,
// mạng chập chờn): mỗi tin mang một `clientId`, server nhớ tin vừa lưu trong ít phút và
// trả lại đúng tin đó khi nhận lại cùng `clientId`.
const CLIENT_ID_TTL_MS = 5 * 60_000;
const MAX_REMEMBERED_SENDS = 5_000;
const recentSends = new Map<string, { at: number; message: unknown }>();   // `${userId}:${clientId}`

function rememberSend(key: string, message: unknown) {
  const now = Date.now();
  // Map giữ thứ tự chèn nên mục cũ nhất nằm đầu: dọn mục hết hạn, và chặn trên tổng số mục
  for (const [k, entry] of recentSends) {
    if (now - entry.at <= CLIENT_ID_TTL_MS && recentSends.size < MAX_REMEMBERED_SENDS) break;
    recentSends.delete(k);
  }
  recentSends.set(key, { at: now, message });
}

export function registerChatHandlers(io: Server, socket: Socket, userId: string) {
  bindIO(io);
  // Socket vào các phòng của gia đình ghi trong token của nó (thông báo, cập nhật cây, cuộc gọi)
  bindSocketFamily(socket, userId);

  /**
   * Hội thoại mở được cho người này trên socket này: thuộc gia đình socket đang mở, họ ở trong
   * hội thoại và còn là thành viên gia đình (kiểm lại ở mỗi sự kiện).
   */
  const isConversationMember = (convId: unknown): convId is string =>
    conversationFamily(socket, userId, convId) !== null;

  onSafe(socket, 'join-conversation', (convId: unknown) => {
    if (isConversationMember(convId)) socket.join(`conv:${convId}`);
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
    const reply = (result: { ok: true; message: unknown } | { ok: false; error: string }) => {
      if (typeof ack === 'function') ack(result);
    };

    const convId = data?.convId;
    if (!isConversationMember(convId)) {
      // Kể cả socket này đã vào phòng từ trước: người vừa bị gỡ không được nghe tiếp
      if (typeof convId === 'string') socket.leave(`conv:${convId}`);
      reply({ ok: false, error: 'Bạn không còn ở trong hội thoại này' });
      return;
    }

    const familyId = conversationFamily(socket, userId, convId);
    const conv = familyId ? conversationFor(familyId, userId, convId) : undefined;
    if (!conv || directPeerGone(conv, userId)) {
      reply({ ok: false, error: PEER_GONE_MESSAGE });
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

    const clientId = typeof data?.clientId === 'string' && data.clientId && data.clientId.length <= 64
      ? data.clientId
      : null;
    const clientKey = clientId ? `${userId}:${clientId}` : null;
    const saved = clientKey ? recentSends.get(clientKey) : undefined;
    if (saved && Date.now() - saved.at <= CLIENT_ID_TTL_MS) {
      // Tin này đã được lưu ở lần gửi trước: không lưu thêm bản nữa, nhưng trả lại chính tin
      // đó để người gửi vẫn thấy nó (lần trước có thể họ đã rớt mạng trước khi nhận được).
      reply({ ok: true, message: saved.message });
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

    // Kèm `client_id` để máy người gửi nhận ra đây là tin mình vừa gửi
    const outgoing = clientId ? { ...(message as object), client_id: clientId } : message;
    if (clientKey) rememberSend(clientKey, outgoing);
    io.to(`conv:${convId}`).emit('new-message', outgoing);
    reply({ ok: true, message: outgoing });
  });

  onSafe(socket, 'typing', (data: { convId?: unknown } | undefined) => {
    const convId = data?.convId;
    if (!isConversationMember(convId)) return;
    socket.to(`conv:${convId}`).emit('user-typing', { convId, userId });
  });

  onSafe(socket, 'stop-typing', (data: { convId?: unknown } | undefined) => {
    const convId = data?.convId;
    if (!isConversationMember(convId)) return;
    socket.to(`conv:${convId}`).emit('user-stop-typing', { convId, userId });
  });

  onSafe(socket, 'mark-read', (convId: unknown) => {
    if (!isConversationMember(convId)) return;
    db.prepare(
      `UPDATE messages SET read_by = json_insert(read_by, '$[#]', ?)
       WHERE conversation_id = ? AND NOT (read_by LIKE '%' || ? || '%') AND sender_id != ?`
    ).run(userId, convId, userId, userId);
    socket.to(`conv:${convId}`).emit('messages-read', { convId, userId });
  });
}

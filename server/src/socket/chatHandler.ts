import { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import db from '../db/database';
import { onSafe } from '../lib/safe';

const MAX_MESSAGE_LENGTH = 10_000;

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

  onSafe(socket, 'send-message', (data: {
    convId?: unknown;
    content?: unknown;
  } | undefined) => {
    const convId = data?.convId;
    if (!isConversationMember(convId, userId)) return;

    // Nội dung chỉ nhận chuỗi. Ảnh đính kèm đi qua REST (POST /conversations/:id/messages)
    // để server tự sinh URL — không nhận mảng `media` tuỳ ý từ client.
    const content = typeof data?.content === 'string'
      ? data.content.slice(0, MAX_MESSAGE_LENGTH).trim()
      : '';
    if (!content) return;

    const id = uuidv4();
    db.prepare(
      'INSERT INTO messages (id, conversation_id, sender_id, content, media, type, read_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(id, convId, userId, content, '[]', 'text', JSON.stringify([userId]));

    const message = db.prepare(
      `SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
       FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.id = ?`
    ).get(id);

    io.to(`conv:${convId}`).emit('new-message', message);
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

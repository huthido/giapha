import { useState, useEffect, useRef } from 'react';
import type { Message, Conversation } from '../../types';
import { Lightbox } from '../ui/Lightbox';
import { ChatHeader } from './ChatHeader';
import { MessageBubble } from './MessageBubble';
import { TypingIndicator } from './TypingIndicator';
import { ChatInput } from './ChatInput';
import { api } from '../../lib/api';
import { useAuth } from '../../contexts/AuthContext';
import { useSocket } from '../../contexts/SocketContext';
import { useCall } from '../../contexts/CallContext';
import { useToast } from '../ui/Toast';

/** Mã riêng cho mỗi tin gửi đi; `crypto.randomUUID` chỉ có ở trang https/localhost. */
function newClientId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface ChatWindowProps { conversation: Conversation; onBack?: () => void; }

export function ChatWindow({ conversation, onBack }: ChatWindowProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Đang chờ server xác nhận một tin: chặn bấm gửi hai lần
  const [sending, setSending] = useState(false);
  // Tin gần nhất chưa được server xác nhận, kèm mã để server nhận ra khi gửi lại
  const unconfirmedRef = useRef<{ text: string; clientId: string } | null>(null);
  const { user } = useAuth();
  const { socket } = useSocket();
  const { callUser } = useCall();
  const { showToast } = useToast();

  const other = conversation.type === 'direct'
    ? conversation.members.find(m => m.id !== user?.id)
    : null;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset khi chuyển sang hội thoại khác
    setLoading(true);
    setMessages([]);
    api.get<Message[]>(`/conversations/${conversation.id}/messages`)
      .then(setMessages)
      .finally(() => setLoading(false));
    socket?.emit('join-conversation', conversation.id);
    return () => { socket?.emit('leave-conversation', conversation.id); };
  }, [conversation.id, socket]);

  useEffect(() => {
    if (!socket) return;
    const onMsg = (msg: Message) => {
      if (msg.conversation_id === conversation.id) {
        setMessages(prev => [...prev, msg]);
        socket.emit('mark-read', conversation.id);
      }
    };
    const onTyping = ({ convId, userId }: { convId: string; userId: string }) => {
      if (convId === conversation.id && userId !== user?.id) {
        setTypingUsers(prev => prev.includes(userId) ? prev : [...prev, userId]);
      }
    };
    const onStop = ({ convId, userId }: { convId: string; userId: string }) => {
      if (convId === conversation.id) setTypingUsers(prev => prev.filter(id => id !== userId));
    };
    socket.on('new-message', onMsg);
    socket.on('user-typing', onTyping);
    socket.on('user-stop-typing', onStop);
    return () => {
      socket.off('new-message', onMsg);
      socket.off('user-typing', onTyping);
      socket.off('user-stop-typing', onStop);
    };
  }, [socket, conversation.id, user?.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleInput = (v: string) => {
    setInput(v);
    socket?.emit('typing', { convId: conversation.id });
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(
      () => socket?.emit('stop-typing', { convId: conversation.id }), 1500
    );
  };

  const sendText = () => {
    const raw = input;
    const text = raw.trim();
    if (!text || sending) return;
    if (!socket?.connected) {
      showToast('Đang mất kết nối, chưa gửi được tin nhắn. Nội dung vẫn còn trong ô nhập.', 'error');
      return;
    }
    // Gửi lại đúng tin chưa được xác nhận thì dùng lại clientId cũ, để server không lưu trùng
    const clientId = unconfirmedRef.current?.text === text ? unconfirmedRef.current.clientId : newClientId();
    unconfirmedRef.current = { text, clientId };
    setSending(true);
    socket.emit('stop-typing', { convId: conversation.id });
    // Nội dung Ở LẠI trong ô nhập cho tới khi server xác nhận đã lưu: gửi lỗi thì không mất gì,
    // kể cả khi người dùng đã gõ thêm trong lúc chờ.
    socket.timeout(10_000).emit(
      'send-message',
      { convId: conversation.id, content: text, type: 'text', clientId },
      (err: Error | null, res?: { ok: boolean; error?: string }) => {
        setSending(false);
        if (!err && res?.ok) {
          unconfirmedRef.current = null;
          // Bỏ phần đã gửi khỏi ô nhập, giữ lại những gì người dùng gõ thêm trong lúc chờ
          setInput(prev => (prev.startsWith(raw) ? prev.slice(raw.length).trimStart() : prev));
          return;
        }
        const preview = text.length > 30 ? `${text.slice(0, 30)}…` : text;
        showToast(
          err
            ? `Chưa xác nhận được tin “${preview}” đã gửi hay chưa. Nội dung vẫn còn trong ô nhập — bấm gửi lại nếu chưa thấy tin.`
            : `Không gửi được tin “${preview}”: ${res?.error ?? 'lỗi không rõ'}`,
          'error',
        );
      },
    );
  };

  const sendFiles = async (files: File[]) => {
    const fd = new FormData();
    files.forEach(f => fd.append('media', f));
    fd.append('type', 'image');
    try {
      const msg = await api.upload<Message>(`/conversations/${conversation.id}/messages`, fd);
      setMessages(prev => [...prev, msg]);
    } catch (err) { showToast(err instanceof Error ? err.message : 'Có lỗi xảy ra', 'error'); }
  };

  const displayName = other?.name || conversation.name || 'Nhóm';

  return (
    <div className="flex flex-col h-full bg-gray-50 dark:bg-gray-950">
      <ChatHeader
        conversation={conversation}
        onBack={onBack}
        onAudioCall={() => other && callUser(other.id, conversation.id, 'audio')}
        onVideoCall={() => other && callUser(other.id, conversation.id, 'video')}
      />

      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
        {loading ? (
          <div className="flex justify-center py-8">
            <div className="w-6 h-6 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
          </div>
        ) : messages.length === 0 ? (
          <div className="text-center py-12 text-gray-400 dark:text-gray-500 text-sm">
            Bắt đầu cuộc trò chuyện với {displayName}
          </div>
        ) : (
          messages.map(msg => (
            <MessageBubble
              key={msg.id}
              message={msg}
              isMe={msg.sender_id === user?.id}
              onImageClick={setLightbox}
            />
          ))
        )}
        {typingUsers.length > 0 && <TypingIndicator />}
        <div ref={bottomRef} />
      </div>

      <ChatInput
        value={input}
        onChange={handleInput}
        onSend={sendText}
        onFiles={sendFiles}
      />

      <Lightbox src={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}

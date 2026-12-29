import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react';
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

// Bản nháp, tin đang chờ xác nhận và trạng thái đang gửi sống NGOÀI component, trong một kho
// có đăng ký lắng nghe: ChatWindow bị gỡ mỗi khi đổi hội thoại, mà kết quả gửi có thể về sau
// lúc đó — callback của cửa sổ CŨ ghi vào kho, cửa sổ MỚI đang mở hội thoại ấy thấy ngay.
// Khoá gồm cả người dùng để bản nháp của tài khoản này không hiện ra cho tài khoản khác
// đăng nhập cùng tab.
interface PendingSend { text: string; raw: string; clientId: string }
const drafts = new Map<string, string>();
const pendingSends = new Map<string, PendingSend>();
// Hội thoại đang có một tin "đang bay" (đã gửi, chưa có ack): không được gửi đè lên
const inFlight = new Set<string>();
// Cửa sổ đang mở của từng hội thoại nhận tin server trả về trong ack
const messageSinks = new Map<string, (msg: Message) => void>();

const storeListeners = new Set<() => void>();
function subscribeStore(listener: () => void) {
  storeListeners.add(listener);
  return () => { storeListeners.delete(listener); };
}
function notifyStore() { storeListeners.forEach(listener => listener()); }

function setDraft(key: string, value: string) {
  if (value) drafts.set(key, value); else drafts.delete(key);
  notifyStore();
}
function setInFlight(key: string, on: boolean) {
  if (on) inFlight.add(key); else inFlight.delete(key);
  notifyStore();
}

// Mã các tin server ĐÃ xác nhận (qua ack hoặc qua `new-message`). Ghi tường minh, không suy
// ra từ việc mục chờ biến mất — mục chờ còn mất khi người dùng sửa ô nhập hay gửi tin khác.
const MAX_CONFIRMED_IDS = 200;
const confirmedIds = new Set<string>();
function markConfirmed(clientId: string) {
  confirmedIds.add(clientId);
  if (confirmedIds.size > MAX_CONFIRMED_IDS) confirmedIds.delete(confirmedIds.values().next().value!);
}

/**
 * Danh sách vừa tải (trang tin mới nhất) THAY cho danh sách đang hiện, chỉ giữ thêm những tin
 * tới qua socket/ack trong lúc đang tải mà trang đó chưa kịp chứa. Tin cũ hơn trang vừa tải
 * thì bỏ: sau một lần mất kết nối dài, giữa chúng và trang mới có thể thiếu tin, ghép vào
 * sẽ thành một mạch trông liền mà thực ra hổng ở giữa.
 */
function mergeLoaded(loaded: Message[], current: Message[]): Message[] {
  if (loaded.length === 0) return current;
  const ids = new Set(loaded.map(m => m.id));
  const last = loaded[loaded.length - 1].created_at;
  return [...loaded, ...current.filter(m => !ids.has(m.id) && m.created_at >= last)];
}

/** Thêm tin vào danh sách, bỏ qua nếu đã có (tin có thể tới qua cả ack lẫn `new-message`). */
function appendMessage(list: Message[], msg: Message): Message[] {
  return list.some(m => m.id === msg.id) ? list : [...list, msg];
}

interface ChatWindowProps { conversation: Conversation; onBack?: () => void; }

export function ChatWindow({ conversation, onBack }: ChatWindowProps) {
  const { user } = useAuth();
  const storeKey = `${user?.id ?? ''}:${conversation.id}`;
  const [messages, setMessages] = useState<Message[]>([]);
  // Ô nhập đọc thẳng từ kho bản nháp: kết quả gửi do cửa sổ cũ xử lý vẫn cập nhật ô này
  const input = useSyncExternalStore(subscribeStore, () => drafts.get(storeKey) ?? '');
  const [loading, setLoading] = useState(true);
  // Tải tin thất bại: hiện lỗi + nút thử lại, không để trông như hội thoại chưa có tin nào
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Đang chờ server xác nhận một tin của hội thoại này: chặn gửi tiếp cho tới khi có kết quả
  const sending = useSyncExternalStore(subscribeStore, () => inFlight.has(storeKey));
  const { socket } = useSocket();
  const { callUser } = useCall();
  const { showToast } = useToast();

  const other = conversation.type === 'direct'
    ? conversation.members.find(m => m.id !== user?.id)
    : null;
  const displayName = other?.name || conversation.name || 'Nhóm';
  // Chat riêng mà người kia đã rời / bị gỡ khỏi gia đình: tin gửi đi không tới ai (server cũng từ chối)
  const otherLeft = other?.in_family === 0;

  const setInput = useCallback((next: string | ((prev: string) => string)) => {
    const prev = drafts.get(storeKey) ?? '';
    setDraft(storeKey, typeof next === 'function' ? next(prev) : next);
  }, [storeKey]);

  // Cửa sổ đang mở nhận tin server trả về trong ack, kể cả khi lệnh gửi do cửa sổ trước
  // (đã bị gỡ lúc đổi hội thoại rồi quay lại) phát đi.
  useEffect(() => {
    const sink = (msg: Message) => setMessages(prev => appendMessage(prev, msg));
    messageSinks.set(storeKey, sink);
    return () => { if (messageSinks.get(storeKey) === sink) messageSinks.delete(storeKey); };
  }, [storeKey]);

  /** Server đã lưu tin đang chờ: bỏ dấu chờ và gỡ phần đã gửi khỏi ô nhập. */
  const confirmSent = useCallback((clientId: string) => {
    markConfirmed(clientId);
    const pending = pendingSends.get(storeKey);
    if (pending?.clientId !== clientId) return;
    pendingSends.delete(storeKey);
    // Giữ lại những gì người dùng gõ thêm trong lúc chờ
    setInput(prev => (prev.startsWith(pending.raw) ? prev.slice(pending.raw.length).trimStart() : prev));
  }, [storeKey, setInput]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset khi chuyển sang hội thoại khác
    setLoading(true);
    setMessages([]);
    setLoadError(null);
    let cancelled = false;
    const loadMessages = () =>
      api.get<Message[]>(`/conversations/${conversation.id}/messages`)
        .then(list => { if (!cancelled) { setMessages(prev => mergeLoaded(list, prev)); setLoadError(null); } })
        .catch(err => {
          console.error(`[chat] không tải được tin nhắn của hội thoại ${conversation.id}`, err);
          if (cancelled) return;
          const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
          setLoadError(`Không tải được tin nhắn của hội thoại này${detail}.`);
        });
    loadMessages().finally(() => { if (!cancelled) setLoading(false); });
    socket?.emit('join-conversation', conversation.id);
    // Kết nối lại là một kết nối mới, server không còn giữ phòng: phải vào lại phòng và tải
    // lại tin, nếu không cửa sổ này im lặng không nhận tin mới nữa.
    const onReconnect = () => {
      socket?.emit('join-conversation', conversation.id);
      void loadMessages();
    };
    socket?.io.on('reconnect', onReconnect);
    return () => {
      cancelled = true;
      socket?.io.off('reconnect', onReconnect);
      socket?.emit('leave-conversation', conversation.id);
    };
  }, [conversation.id, socket, reloadTick]);

  useEffect(() => {
    if (!socket) return;
    const onMsg = (msg: Message) => {
      if (msg.conversation_id === conversation.id) {
        setMessages(prev => appendMessage(prev, msg));
        socket.emit('mark-read', conversation.id);
        // Tin của chính mình đã về tới nơi: coi như đã xác nhận, kể cả khi ack bị mất
        if (msg.client_id && msg.sender_id === user?.id) confirmSent(msg.client_id);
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
  }, [socket, conversation.id, user?.id, confirmSent]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleInput = (v: string) => {
    // Người dùng đã sửa hay xoá nội dung tin chưa xác nhận → lần gửi tới là một tin MỚI,
    // không được dùng lại mã cũ (server sẽ tưởng là gửi lại và bỏ qua).
    const pending = pendingSends.get(storeKey);
    if (!sending && pending && v.trim() !== pending.text) pendingSends.delete(storeKey);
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
    // Gửi lại đúng tin chưa được xác nhận thì dùng lại mã cũ, để server không lưu trùng
    const previous = pendingSends.get(storeKey);
    const clientId = previous?.text === text ? previous.clientId : newClientId();
    pendingSends.set(storeKey, { text, raw, clientId });
    setInFlight(storeKey, true);
    socket.emit('stop-typing', { convId: conversation.id });
    // Nội dung Ở LẠI trong ô nhập (và trong kho bản nháp) cho tới khi server xác nhận đã lưu:
    // gửi lỗi thì không mất gì, kể cả khi người dùng đã chuyển sang hội thoại khác.
    socket.timeout(10_000).emit(
      'send-message',
      { convId: conversation.id, content: text, type: 'text', clientId },
      (err: Error | null, res?: { ok: boolean; error?: string; message?: Message }) => {
        setInFlight(storeKey, false);
        if (!err && res?.ok) {
          // Server trả lại chính tin đã lưu: hiện nó ngay cả khi `new-message` không tới
          // (vd. vừa rớt mạng rồi gửi lại)
          if (res.message) messageSinks.get(storeKey)?.(res.message);
          confirmSent(clientId);
          return;
        }
        // Hết giờ chờ ack nhưng tin đã về qua `new-message` → đã gửi xong, không báo lỗi
        if (err && confirmedIds.has(clientId)) return;
        const preview = text.length > 30 ? `${text.slice(0, 30)}…` : text;
        const where = `hội thoại “${displayName}”`;
        showToast(
          err
            ? `Chưa xác nhận được tin “${preview}” trong ${where} đã gửi hay chưa. Nội dung vẫn được giữ ở ô nhập của hội thoại đó — bấm gửi lại nếu chưa thấy tin.`
            : `Không gửi được tin “${preview}” trong ${where}: ${res?.error ?? 'lỗi không rõ'}. Nội dung vẫn được giữ ở ô nhập của hội thoại đó.`,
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
      setMessages(prev => appendMessage(prev, msg));
    } catch (err) { showToast(err instanceof Error ? err.message : 'Có lỗi xảy ra', 'error'); }
  };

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
          // Tải lỗi thì KHÔNG hiện lời mời "bắt đầu trò chuyện" — khối báo lỗi bên dưới lo
          loadError ? null :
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
        {loadError && !loading && (
          // Hiện cả khi đang có tin cũ trên màn hình (tải lại sau khi kết nối lại bị lỗi):
          // danh sách lúc đó có thể thiếu tin mới
          <div role="alert" className="text-center py-4 text-sm">
            <p className="text-red-600 dark:text-red-400">{loadError}</p>
            <button
              type="button"
              onClick={() => setReloadTick(t => t + 1)}
              className="mt-2 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-medium"
            >
              Thử lại
            </button>
          </div>
        )}
        {typingUsers.length > 0 && <TypingIndicator />}
        <div ref={bottomRef} />
      </div>

      {otherLeft ? (
        <p className="px-4 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] bg-white dark:bg-gray-900 border-t border-gray-100 dark:border-gray-800 text-center text-sm text-gray-500 dark:text-gray-400">
          {displayName} không còn ở trong gia đình nên không nhận được tin nhắn.
        </p>
      ) : (
        <ChatInput
          value={input}
          onChange={handleInput}
          onSend={sendText}
          onFiles={sendFiles}
        />
      )}

      <Lightbox src={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}

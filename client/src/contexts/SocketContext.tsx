import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { io, Socket } from 'socket.io-client';
import { useAuth } from './AuthContext';
import { api, FAMILY_REQUIRED_EVENT } from '../lib/api';
import type { User } from '../types';

interface SocketContextType {
  socket: Socket | null;
  onlineUsers: Set<string>;
}

const SocketContext = createContext<SocketContextType>({ socket: null, onlineUsers: new Set() });

export function SocketProvider({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  const [socket, setSocket] = useState<Socket | null>(null);
  const [onlineUsers, setOnlineUsers] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!token) return; // socket của phiên trước đã được bỏ trong cleanup bên dưới

    const s = io({ auth: { token }, transports: ['websocket', 'polling'] });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- kết nối là tài nguyên ngoài, tạo trong effect rồi mới đưa được vào context
    setSocket(s);

    s.on('online-users', (ids: string[]) => setOnlineUsers(new Set(ids)));
    s.on('user-online', (id: string) => setOnlineUsers(prev => new Set([...prev, id])));
    s.on('user-offline', (id: string) => setOnlineUsers(prev => { const n = new Set(prev); n.delete(id); return n; }));

    // Có hai trường hợp socket.io KHÔNG tự nối lại (s.active === false):
    //  - server chủ động ngắt ('io server disconnect'): mật khẩu vừa được đổi ở nơi khác, hoặc
    //    mình vừa bị gỡ khỏi gia đình đang mở / gia đình đó vừa bị xoá;
    //  - server từ chối ngay lúc bắt tay (connect_error từ middleware): máy này đang ngủ hoặc mất
    //    mạng lúc mật khẩu bị đổi nên không nhận được lệnh ngắt, tới khi nối lại thì token đã bị thu hồi.
    // Khi đó hỏi lại server xem phiên còn hiệu lực không — hết thì api.ts đưa về trang đăng nhập,
    // còn thì nối lại; nếu không, trang trông bình thường nhưng không nhận tin nhắn, thông báo
    // hay cuộc gọi nào nữa. Hỏi không được (mất mạng, 502) thì thử lại thưa dần, tối đa 30 giây một lần.
    // Lần đầu chờ một nhịp rồi mới hỏi: nếu chính trình duyệt này vừa đổi mật khẩu ở tab khác thì
    // token mới về tới nơi trước (effect này chạy lại với socket mới), khỏi hỏi bằng token đã bị thu hồi.
    let disposed = false;
    let recheckTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const recheckSession = () => {
      if (disposed || s.connected) return;
      api.get<User>('/auth/me')
        .then(me => {
          if (disposed) return;
          // Bị ngắt vì không còn ở gia đình đang mở (bị gỡ, hoặc gia đình bị xoá): báo để
          // AuthContext hỏi lại phiên và đưa về trang "Gia đình của tôi", thay vì để nguyên màn
          // hình của một gia đình mình không còn xem được.
          if (!me.family_id) window.dispatchEvent(new Event(FAMILY_REQUIRED_EVENT));
          if (!s.connected) s.connect();
        })
        .catch(err => {
          // Phiên hết hiệu lực thì api.ts đã đăng xuất và cleanup bên dưới huỷ lần thử kế tiếp
          console.error('[socket] Mất kết nối realtime và chưa kiểm lại được phiên đăng nhập, sẽ thử lại', err);
          scheduleRecheck();
        });
    };
    const scheduleRecheck = () => {
      if (disposed) return;
      clearTimeout(recheckTimer);
      recheckTimer = setTimeout(recheckSession, Math.min(1500 * 2 ** attempts, 30_000));
      attempts += 1;
    };

    s.on('connect', () => { attempts = 0; clearTimeout(recheckTimer); });
    s.on('disconnect', (reason) => {
      if (reason === 'io server disconnect') scheduleRecheck();
    });
    s.on('connect_error', (err) => {
      if (s.active) return; // lỗi mạng tạm thời: socket.io tự thử lại
      console.error('[socket] Server từ chối kết nối realtime', err);
      scheduleRecheck();
    });
    // Có mạng lại: thử ngay thay vì chờ hết khoảng lùi
    const onOnline = () => {
      if (disposed || s.connected || s.active) return;
      attempts = 0;
      scheduleRecheck();
    };
    window.addEventListener('online', onOnline);

    return () => {
      disposed = true;
      clearTimeout(recheckTimer);
      window.removeEventListener('online', onOnline);
      s.disconnect();
      setSocket(null);
    };
  }, [token]);

  return (
    <SocketContext.Provider value={{ socket, onlineUsers }}>
      {children}
    </SocketContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- hook đi kèm provider trong cùng file
export function useSocket() {
  return useContext(SocketContext);
}

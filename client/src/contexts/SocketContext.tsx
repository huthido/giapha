import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { io, Socket } from 'socket.io-client';
import { useAuth } from './AuthContext';
import { api } from '../lib/api';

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

    // Server chủ động ngắt (mật khẩu vừa được đổi ở nơi khác): socket.io KHÔNG tự nối lại trong
    // trường hợp này. Hỏi lại server xem phiên còn hiệu lực không — hết thì api.ts đưa về trang
    // đăng nhập, còn thì nối lại; nếu không, trang trông bình thường nhưng không nhận tin nhắn,
    // thông báo hay cuộc gọi nào nữa.
    // Chờ một nhịp rồi mới hỏi: nếu chính trình duyệt này vừa đổi mật khẩu ở tab khác thì token
    // mới về tới nơi trước (effect này chạy lại với socket mới), khỏi hỏi bằng token đã bị thu hồi.
    let disposed = false;
    let recheckTimer: ReturnType<typeof setTimeout> | undefined;
    s.on('disconnect', (reason) => {
      if (reason !== 'io server disconnect') return;
      clearTimeout(recheckTimer);
      recheckTimer = setTimeout(() => {
        if (disposed) return;
        api.get('/auth/me')
          .then(() => { if (!disposed) s.connect(); })
          .catch(err => console.error('[socket] Server đã ngắt kết nối và không kiểm lại được phiên đăng nhập', err));
      }, 1500);
    });

    return () => { disposed = true; clearTimeout(recheckTimer); s.disconnect(); setSocket(null); };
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

import { createContext, useContext, useState, useEffect } from 'react';
import type { ReactNode } from 'react';
import type { User } from '../types';
import { api, SESSION_EXPIRED_EVENT } from '../lib/api';

interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  updateUser: (user: User) => void;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(localStorage.getItem('giapha_token'));
  // Chỉ phải chờ khi có token cần hỏi lại server; không có token thì biết ngay là chưa đăng nhập
  const [loading, setLoading] = useState(() => !!localStorage.getItem('giapha_token'));

  useEffect(() => {
    const storedToken = localStorage.getItem('giapha_token');
    if (storedToken) {
      api.get<User>('/auth/me')
        .then(u => setUser(u))
        .catch(() => { localStorage.removeItem('giapha_token'); setToken(null); })
        .finally(() => setLoading(false));
    }
  }, []);

  // api.ts đã xoá token khỏi localStorage khi server báo phiên hết hiệu lực; bỏ nốt trạng thái
  // trong bộ nhớ để các route bảo vệ đưa về trang đăng nhập.
  useEffect(() => {
    const onExpired = () => { setToken(null); setUser(null); };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  // Tab khác của cùng trình duyệt đăng xuất, đăng nhập hoặc đổi mật khẩu: localStorage dùng
  // chung nên các gọi API của tab này đã theo token mới, nhưng trạng thái trong bộ nhớ (và kết
  // nối realtime mở bằng token cũ) thì chưa. Sự kiện `storage` chỉ bắn ở các tab KHÁC tab ghi.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'giapha_token' && e.key !== null) return; // null = localStorage.clear()
      const next = localStorage.getItem('giapha_token');
      setToken(next);
      if (!next) { setUser(null); return; }
      api.get<User>('/auth/me')
        .then(u => setUser(u))
        .catch(err => {
          // Token hỏng thì api.ts đã tự đăng xuất; lỗi khác (mất mạng…) giữ nguyên người dùng đang hiển thị
          console.error('[auth] Không tải lại được thông tin sau khi tab khác đổi phiên đăng nhập', err);
        });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const login = (t: string, u: User) => {
    localStorage.setItem('giapha_token', t);
    setToken(t);
    setUser(u);
  };

  const logout = () => {
    localStorage.removeItem('giapha_token');
    setToken(null);
    setUser(null);
  };

  const updateUser = (u: User) => setUser(u);

  return (
    <AuthContext.Provider value={{ user, token, login, logout, updateUser, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- hook đi kèm provider trong cùng file
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

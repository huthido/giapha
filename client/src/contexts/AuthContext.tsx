import { createContext, useContext, useState, useEffect, useRef } from 'react';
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

/** Id người dùng ghi trong JWT (chỉ để so sánh ở client, không phải để tin), null nếu không đọc được. */
function tokenUserId(token: string): string | null {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { userId?: unknown };
    return typeof payload.userId === 'string' ? payload.userId : null;
  } catch {
    return null; // token không đúng dạng: coi như của người khác, server sẽ là bên quyết định
  }
}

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
    const onExpired = () => { setToken(null); setUser(null); setLoading(false); };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  // Tab khác của cùng trình duyệt đăng xuất, đăng nhập hoặc đổi mật khẩu: localStorage dùng
  // chung nên các gọi API của tab này đã theo token mới, nhưng trạng thái trong bộ nhớ (và kết
  // nối realtime mở bằng token cũ) thì chưa. Sự kiện `storage` chỉ bắn ở các tab KHÁC tab ghi.
  const userRef = useRef<User | null>(null);
  useEffect(() => { userRef.current = user; }, [user]);

  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // Tải người dùng của token `expected`; lỗi tạm thời (mất mạng, 502) thì thử lại thưa dần.
    // Dừng khi phiên lại đổi tiếp (kể cả bị api.ts đăng xuất vì token hết hiệu lực).
    const loadUser = (expected: string, attempt: number) => {
      api.get<User>('/auth/me')
        .then(u => {
          if (localStorage.getItem('giapha_token') !== expected) return;
          setUser(u);
          setLoading(false);
        })
        .catch(err => {
          if (localStorage.getItem('giapha_token') !== expected) return;
          console.error('[auth] Không tải được thông tin sau khi tab khác đổi phiên đăng nhập, sẽ thử lại', err);
          retryTimer = setTimeout(() => loadUser(expected, attempt + 1), Math.min(2000 * 2 ** attempt, 30_000));
        });
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'giapha_token' && e.key !== null) return; // null = localStorage.clear()
      clearTimeout(retryTimer);
      const next = localStorage.getItem('giapha_token');
      setToken(next);
      if (!next) { setUser(null); setLoading(false); return; }
      // Token của NGƯỜI KHÁC (tab kia đăng xuất rồi đăng nhập tài khoản khác): mọi gọi API của tab
      // này đã chạy dưới tên người mới, nên không được tiếp tục hiển thị người cũ — hiện màn hình
      // chờ cho tới khi tải được người mới. Cùng một người (vừa đổi mật khẩu) thì giữ nguyên giao diện.
      if (tokenUserId(next) !== userRef.current?.id) { setUser(null); setLoading(true); }
      loadUser(next, 0);
    };
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener('storage', onStorage); clearTimeout(retryTimer); };
  }, []);

  const login = (t: string, u: User) => {
    localStorage.setItem('giapha_token', t);
    setToken(t);
    setUser(u);
    setLoading(false); // có thể đang chờ tải người dùng theo token của tab khác
  };

  const logout = () => {
    localStorage.removeItem('giapha_token');
    setToken(null);
    setUser(null);
    setLoading(false);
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

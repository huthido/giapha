import { createContext, useContext, useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { FamilySummary, User } from '../types';
import { api, FAMILY_REQUIRED_EVENT, SESSION_EXPIRED_EVENT, SESSION_LOAD_TIMEOUT_MS, timeoutSignal } from '../lib/api';
import { forgetPasswordMaybeChanged, ownPasswordBody } from '../lib/ownPassword';
import type { OwnPasswordInput } from '../lib/ownPassword';

/** Phần thông tin gia đình server trả kèm token mới (đổi gia đình, tạo gia đình, nhận lời mời). */
export interface FamilySession {
  token: string;
  family_id: string | null;
  family_name: string | null;
  role: 'admin' | 'member' | null;
  families: FamilySummary[];
  is_server_admin: number;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  updateUser: (user: User) => void;
  /** Đang hỏi server xem token thuộc về ai; chưa biết có đăng nhập hay không. */
  loading: boolean;
  /** Câu lỗi của lần hỏi gần nhất (mất mạng, máy chủ lỗi); null khi chưa hỏng lần nào. */
  loadError: string | null;
  /** Hỏi lại ngay, không chờ lần tự thử lại kế tiếp. */
  retrySession: () => void;
  /** Lần hỏi lại do người dùng bấm đang chạy (để khoá nút và báo "đang thử"). */
  retrying: boolean;
  /**
   * Hỏi lại server thông tin phiên (vd. sau khi nhận lời mời vào một gia đình). Trả về người dùng
   * mới nhất; ném lỗi nếu hỏi không được.
   */
  refreshSession: () => Promise<User>;
  /**
   * Mở một gia đình khác mà mình là thành viên. Gia đình đang mở nằm trong token, nên đổi gia đình
   * là nhận token mới rồi TẢI LẠI TRANG: không để sót dữ liệu của gia đình cũ trong bộ nhớ, và kết
   * nối realtime mở lại theo gia đình mới. Chỉ trả về khi thất bại (ném lỗi).
   */
  switchFamily: (familyId: string) => Promise<void>;
  /** Tạo gia đình mới (mình là quản trị viên đầu tiên) rồi mở nó, như switchFamily. */
  /** `ownPassword`: chỉ gửi khi server đã đòi đặt mật khẩu mới (xem lib/ownPassword). */
  createFamily: (name: string, ownPassword?: OwnPasswordInput) => Promise<void>;
  /** Dùng token mới server vừa cấp cho một gia đình (sau khi nhận lời mời) rồi tải lại trang ở `path`. */
  adoptFamilySession: (session: FamilySession, path?: string) => void;
}


const AuthContext = createContext<AuthContextType | null>(null);

/** Một trường chuỗi trong JWT (chỉ để so sánh ở client, không phải để tin), null nếu không đọc được. */
function tokenClaim(token: string | null, claim: 'userId' | 'fid'): string | null {
  if (!token) return null;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
    const value = payload[claim];
    return typeof value === 'string' ? value : null;
  } catch {
    return null; // token không đúng dạng: coi như của người khác, server sẽ là bên quyết định
  }
}

/** Id người dùng ghi trong JWT. */
const tokenUserId = (token: string): string | null => tokenClaim(token, 'userId');

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(localStorage.getItem('giapha_token'));
  // Chỉ phải chờ khi có token cần hỏi lại server; không có token thì biết ngay là chưa đăng nhập
  const [loading, setLoading] = useState(() => !!localStorage.getItem('giapha_token'));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryRef = useRef<() => void>(() => {});

  // api.ts đã xoá token khỏi localStorage khi server báo phiên hết hiệu lực; bỏ nốt trạng thái
  // trong bộ nhớ để các route bảo vệ đưa về trang đăng nhập.
  useEffect(() => {
    const onExpired = () => { setToken(null); setUser(null); setLoading(false); setLoadError(null); };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  const userRef = useRef<User | null>(null);
  useEffect(() => { userRef.current = user; }, [user]);
  // Token mà tab này đang chạy, để nhận ra tab khác vừa đổi gia đình
  const tokenRef = useRef<string | null>(token);
  useEffect(() => { tokenRef.current = token; }, [token]);
  const reloadRef = useRef<() => void>(() => {});

  // Hỏi server xem token đang lưu thuộc về ai: lúc mở trang, và mỗi khi tab khác đổi phiên.
  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // Tải người dùng của token `expected`. Chỉ server mới được kết luận token hết hiệu lực (khi đó
    // api.ts tự đăng xuất); lỗi tạm thời (mất mạng, 502) thì GIỮ token, báo lỗi ra màn chờ và thử
    // lại thưa dần — xoá token ở đây sẽ đăng xuất oan cả các tab khác chỉ vì rớt mạng lúc mở trang.
    // Dừng khi phiên lại đổi tiếp.
    let loadSeq = 0; // chỉ lần hỏi mới nhất được ghi kết quả

    // Token đang lưu không còn là `expected`: kết quả của lần hỏi này bỏ đi. Nếu token đã bị XOÁ
    // mà không qua logout() (code khác ghi thẳng localStorage) thì không còn ai gỡ màn chờ, nên
    // đưa trạng thái về "chưa đăng nhập" ở đây. Còn token khác thì đã có lần hỏi riêng cho nó.
    const superseded = (expected: string): boolean => {
      const current = localStorage.getItem('giapha_token');
      if (current === expected) return false;
      if (current === null) { setToken(null); setUser(null); setLoading(false); setLoadError(null); }
      return true;
    };

    const loadUser = (expected: string, attempt: number) => {
      clearTimeout(retryTimer);
      const seq = ++loadSeq;
      if (superseded(expected)) { setRetrying(false); return; }
      // /auth/me treo quá lâu thì coi là hỏng, để màn chờ không đứng yên vô hạn
      const timeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
      api.get<User>('/auth/me', timeout.signal)
        .then(u => {
          if (seq !== loadSeq || superseded(expected)) return;
          // Máy chủ vừa trả lời là phiên của tài khoản này còn sống: nếu có một yêu cầu đặt mật
          // khẩu mới "chưa rõ kết quả" trước đó thì nó đã không đổi mật khẩu (đổi là phiên bị thu
          // hồi), hoặc phiên này đã nhận token mới. Lời nhắc ở màn hình đăng nhập hết việc.
          forgetPasswordMaybeChanged(u.email);
          setUser(u);
          setLoadError(null);
          setLoading(false);
        })
        .catch(err => {
          if (seq !== loadSeq || superseded(expected)) return; // đã có lần hỏi mới hơn, đã đăng xuất hoặc đổi phiên
          const timedOut = err instanceof DOMException && err.name === 'AbortError';
          console.error('[auth] Không tải được thông tin đăng nhập, sẽ thử lại', err);
          setLoadError(timedOut ? 'Máy chủ phản hồi quá chậm'
            : err instanceof Error ? err.message : 'Không tải được thông tin đăng nhập');
          retryTimer = setTimeout(() => loadUser(expected, attempt + 1), Math.min(2000 * 2 ** attempt, 30_000));
        })
        .finally(() => {
          timeout.cancel();
          if (seq === loadSeq) setRetrying(false);
        });
    };
    retryRef.current = () => {
      const current = localStorage.getItem('giapha_token');
      if (!current) { superseded(''); return; } // token đã mất: về trạng thái chưa đăng nhập
      setRetrying(true);
      loadUser(current, 0);
    };
    // Hỏi lại lặng lẽ (không bật trạng thái "đang thử lại" của màn chờ)
    reloadRef.current = () => {
      const current = localStorage.getItem('giapha_token');
      if (current) loadUser(current, 0);
    };

    // Server báo phiên này không mở gia đình nào trong khi giao diện vẫn tưởng là có (vừa bị gỡ
    // khỏi gia đình, hoặc gia đình vừa bị xoá): hỏi lại phiên để các route đưa về trang "Gia đình
    // của tôi". Đã biết là không có gia đình thì thôi, khỏi hỏi lặp.
    const onFamilyRequired = () => { if (userRef.current?.family_id) reloadRef.current(); };
    window.addEventListener(FAMILY_REQUIRED_EVENT, onFamilyRequired);

    const stored = localStorage.getItem('giapha_token');
    if (stored) loadUser(stored, 0);

    // Tab khác của cùng trình duyệt đăng xuất, đăng nhập hoặc đổi mật khẩu: localStorage dùng
    // chung nên các gọi API của tab này đã theo token mới, nhưng trạng thái trong bộ nhớ (và kết
    // nối realtime mở bằng token cũ) thì chưa. Sự kiện `storage` chỉ bắn ở các tab KHÁC tab ghi.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'giapha_token' && e.key !== null) return; // null = localStorage.clear()
      clearTimeout(retryTimer);
      setLoadError(null);
      const next = localStorage.getItem('giapha_token');
      // Tab khác vừa ĐỔI GIA ĐÌNH (cùng người, token mang gia đình khác): mọi gọi API của tab này
      // đã sang gia đình mới trong khi màn hình còn dữ liệu của gia đình cũ → tải lại cả trang.
      const previous = tokenRef.current;
      if (next && previous && tokenUserId(next) === tokenUserId(previous)
        && tokenClaim(next, 'fid') !== tokenClaim(previous, 'fid')) {
        window.location.reload();
        return;
      }
      setToken(next);
      if (!next) { setUser(null); setLoading(false); return; }
      // Token của NGƯỜI KHÁC (tab kia đăng xuất rồi đăng nhập tài khoản khác): mọi gọi API của tab
      // này đã chạy dưới tên người mới, nên không được tiếp tục hiển thị người cũ — hiện màn hình
      // chờ cho tới khi tải được người mới. Cùng một người (vừa đổi mật khẩu) thì giữ nguyên giao diện.
      if (tokenUserId(next) !== userRef.current?.id) { setUser(null); setLoading(true); }
      loadUser(next, 0);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(FAMILY_REQUIRED_EVENT, onFamilyRequired);
      clearTimeout(retryTimer);
      loadSeq += 1;
    };
  }, []);

  const login = (t: string, u: User) => {
    // Tài khoản này vừa đăng nhập được (hoặc phiên vừa nhận token mới): lời nhắc "chưa rõ mật
    // khẩu đã đổi hay chưa" dành cho nó ở màn hình đăng nhập hết việc
    forgetPasswordMaybeChanged(u.email);
    localStorage.setItem('giapha_token', t);
    setToken(t);
    setUser(u);
    setLoading(false); // có thể đang chờ tải người dùng theo token của tab khác
    setLoadError(null);
  };

  const logout = () => {
    // KHÔNG bỏ lời nhắc "chưa rõ mật khẩu đã đổi hay chưa" ở đây: đăng xuất không cho biết gì về
    // kết quả của yêu cầu trước đó, và người này sắp cần đúng lời nhắc ấy ở màn hình đăng nhập.
    localStorage.removeItem('giapha_token');
    setToken(null);
    setUser(null);
    setLoading(false);
    setLoadError(null);
  };

  const retrySession = () => retryRef.current();

  const updateUser = (u: User) => setUser(u);

  const refreshSession = async (): Promise<User> => {
    const expected = localStorage.getItem('giapha_token');
    const fresh = await api.get<User>('/auth/me');
    // Phiên đã đổi trong lúc chờ (đăng xuất, tab khác đăng nhập người khác): không ghi đè
    if (localStorage.getItem('giapha_token') === expected) {
      setUser(fresh);
      // Phiên này còn sống, tức yêu cầu "chưa rõ kết quả" trước đó đã không đổi mật khẩu
      forgetPasswordMaybeChanged(fresh.email);
    }
    return fresh;
  };

  const adoptFamilySession = (session: FamilySession, path = '/') => {
    // Phiên này vừa được server cấp token mới: không còn gì "chưa rõ" về mật khẩu của nó
    forgetPasswordMaybeChanged(userRef.current?.email);
    localStorage.setItem('giapha_token', session.token);
    window.location.assign(path);
  };

  const switchFamily = async (familyId: string): Promise<void> => {
    adoptFamilySession(await api.post<FamilySession>('/auth/switch-family', { family_id: familyId }));
  };

  const createFamily = async (name: string, ownPassword?: OwnPasswordInput): Promise<void> => {
    adoptFamilySession(await api.post<FamilySession>(
      '/families', ownPassword ? { name, ...ownPasswordBody(ownPassword) } : { name },
    ));
  };

  return (
    <AuthContext.Provider value={{
      user, token, login, logout, updateUser, loading, loadError, retrySession, retrying,
      refreshSession, switchFamily, createFamily, adoptFamilySession,
    }}>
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

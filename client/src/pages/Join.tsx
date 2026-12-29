import { useState, useEffect, type FormEvent } from 'react';
import { useSearchParams, useNavigate, useLocation, Link } from 'react-router-dom';
import type { OAuthNoticeState } from '../lib/oauthErrors';
import { GitBranch, Eye, EyeOff, UserCheck, AlertCircle } from 'lucide-react';
import { api, ApiError, SESSION_LOAD_TIMEOUT_MS, timeoutSignal } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import type { FamilySession } from '../contexts/AuthContext';
import type { User } from '../types';
import { useToast } from '../components/ui/Toast';
import { savePendingInvite, clearPendingInvite } from '../lib/pendingInvite';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { Avatar } from '../components/ui/Avatar';
import { formatDate } from '../lib/utils';
import { OwnPasswordField } from '../components/auth/OwnPasswordField';
import {
  needsOwnPassword, ownPasswordBody, ownPasswordReady, EMPTY_OWN_PASSWORD,
  rememberPasswordMaybeChanged, passwordMaybeChangedNotice, REGISTER_PASSWORD_MIN_LENGTH,
} from '../lib/ownPassword';
import type { OwnPasswordState } from '../lib/ownPassword';

const SERVER = import.meta.env.VITE_SERVER_URL ?? 'http://localhost:5109';

interface InvitePreview {
  id: string;
  token: string;
  inviter_name: string;
  inviter_avatar: string | null;
  inviter_id: string;
  /** Gia đình mà lời mời đưa người nhận vào. */
  family_name: string;
  relation_type: string | null;
  invitee_name: string | null;
  invitee_dob: string | null;
  invitee_gender: string | null;
  message: string | null;
  expires_at: string;
}

type Mode = 'register' | 'login';

export function Join() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const navigate = useNavigate();
  const { user, login, adoptFamilySession } = useAuth();
  const { showToast } = useToast();

  const [preview, setPreview] = useState<InvitePreview | null>(null);
  // retryable: chưa TẢI được lời mời (mất mạng, máy chủ lỗi, quá giờ) — lời mời có thể vẫn còn
  // hiệu lực nên cho thử lại; không retryable: server đã trả lời dứt khoát là lời mời không dùng được.
  const [previewFailure, setPreviewFailure] = useState<{ message: string; retryable: boolean; title?: string } | null>(
    () => token ? null : { message: 'Link mời không hợp lệ', retryable: false },
  );
  const [previewLoading, setPreviewLoading] = useState(() => !!token);
  // Lúc MỞ trang trình duyệt có token hay không. Giữ qua các lần "Thử lại": token hết hạn bị
  // /auth/me xoá khỏi localStorage ngay sau đó, nhưng người này vẫn là người từng đăng nhập.
  const [hadTokenAtOpen] = useState(() => !!localStorage.getItem('giapha_token'));
  const [previewAttempt, setPreviewAttempt] = useState(0);

  // Lời nhắc do trang đăng nhập gửi sang khi đăng nhập Google/Facebook bị từ chối vì email đã có
  // tài khoản (xem lib/oauthErrors). Người đó đã có tài khoản nên mở sẵn tab đăng nhập.
  const locationState = useLocation().state as (OAuthNoticeState & OwnPasswordState) | null;
  const oauthNotice = locationState?.oauthNotice ?? '';
  const [mode, setMode] = useState<Mode>(() => (oauthNotice ? 'login' : 'register'));
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [accepting, setAccepting] = useState(false);
  // Server đòi tài khoản đặt mật khẩu mới trước khi vào gia đình này (mật khẩu hiện tại từng do
  // người khác đặt hộ, xem lib/ownPassword). Trang /auth/callback gặp trước thì báo sẵn qua state.
  const [ownPasswordNeeded, setOwnPasswordNeeded] = useState(() => !!locationState?.ownPasswordRequired);
  const [ownPassword, setOwnPassword] = useState(EMPTY_OWN_PASSWORD);

  useEffect(() => {
    if (!token) return;
    let stale = false;
    // Đọc NGAY lúc này: nếu token đã hết hạn thì /auth/me (chạy song song) sẽ xoá nó khỏi
    // localStorage, và tới lúc preview trả lời ta không còn biết người này từng đăng nhập.
    const hadToken = hadTokenAtOpen || !!localStorage.getItem('giapha_token');
    // Đã nhận được token gia đình và đang rời trang: giữ vòng quay, không vẽ gì khác trong lúc chờ
    let redirecting = false;
    // Có giới hạn chờ: máy chủ treo thì thành lỗi thử lại được, không quay mãi
    const timeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
    api.get<InvitePreview>(`/invites/preview/${token}`, timeout.signal)
      .then(data => {
        if (stale) return;
        setPreview(data);
        setName(data.invitee_name ?? '');
      })
      .catch(async (err: unknown) => {
        if (stale) return;
        // Lời mời "đã dùng" có thể do CHÍNH người đang đăng nhập đã nhận ở lần trước mà phản hồi
        // không về tới trình duyệt (rồi họ tải lại trang, hoặc được trang đăng nhập Google/Facebook
        // đưa về đây). Hỏi lại server: nó chỉ trả token cho đúng người đã nhận và còn là thành
        // viên, không ghi gì thêm; ai khác thì vẫn bị từ chối và trang báo lỗi như thường.
        if (err instanceof ApiError && err.status === 410 && hadToken) {
          const retry = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
          try {
            const joined = await api.post<FamilySession>(`/invites/accept/${token}`, undefined, retry.signal);
            if (!stale) {
              redirecting = true;
              adoptFamilySession(joined);
            }
            return;
          } catch (again) {
            // Bị từ chối dứt khoát (4xx, trừ 429) là chuyện thường: lời mời đã dùng bởi người khác,
            // đi tiếp xuống dưới để báo đúng lý do của lời mời. Còn lại (mất mạng, quá giờ, 5xx,
            // 429) là CHƯA hỏi được: không được báo dứt khoát "không hợp lệ", cho thử lại.
            // 401 cũng là chưa hỏi được: phiên đăng nhập đã hết hạn nên server chưa biết đây là ai.
            // Thử lại không giúp gì (token đã bị bỏ), phải đăng nhập lại rồi mở lại link.
            if (again instanceof ApiError && again.status === 401) {
              if (!stale) {
                setPreviewFailure({
                  title: 'Phiên đăng nhập đã hết hạn',
                  message: 'Lời mời này đã được dùng, nhưng chưa kiểm tra được có phải chính bạn đã nhận nó hay không. Hãy đăng nhập lại rồi mở lại link mời.',
                  retryable: false,
                });
              }
              return;
            }
            const refused = again instanceof ApiError && again.status >= 400 && again.status < 500 && again.status !== 429;
            if (!refused) {
              console.error('[join] Chưa hỏi lại được lời mời đã dùng', again);
              if (!stale) {
                setPreviewFailure({
                  message: 'Lời mời này đã được dùng, nhưng chưa kiểm tra được có phải chính bạn đã nhận nó hay không. Hãy thử lại.',
                  retryable: true,
                });
              }
              return;
            }
          } finally {
            retry.cancel();
          }
          if (stale) return;
        }
        // Chỉ câu trả lời 4xx của server mới nói lên điều gì về lời mời; còn lại là hỏng đường truyền
        const rejected = err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429;
        if (!rejected) console.error('[join] Chưa tải được lời mời', err);
        const timedOut = err instanceof DOMException && err.name === 'AbortError';
        setPreviewFailure({
          message: timedOut ? 'Máy chủ phản hồi quá chậm' : err instanceof Error ? err.message : 'Lỗi tải lời mời',
          retryable: !rejected,
        });
      })
      .finally(() => {
        timeout.cancel();
        if (!stale && !redirecting) setPreviewLoading(false);
      });
    return () => { stale = true; timeout.cancel(); };
  }, [token, previewAttempt]); // eslint-disable-line react-hooks/exhaustive-deps -- adoptFamilySession không đổi hành vi giữa các lần vẽ

  const retryPreview = () => {
    setPreviewFailure(null);
    setPreviewLoading(true);
    setPreviewAttempt(n => n + 1);
  };

  // Đăng nhập Google/Facebook rời khỏi trang này; mã mời được gửi cho trang /auth/callback (xem
  // lib/pendingInvite). Chỉ lưu LÚC BẤM (không phải lúc hiển thị link), và mọi cách nhận lời mời
  // khác đều xoá nó: mã còn sót sẽ bị lần đăng nhập Google/Facebook sau trên máy này đem ra dùng.
  const oauthLink = (provider: 'google' | 'facebook') => `${SERVER}/api/auth/${provider}`;
  const rememberInviteForOAuth = () => savePendingInvite(token);

  /**
   * Nhận lời mời = vào gia đình của người mời. Gia đình đang mở nằm trong token, nên server trả
   * token MỚI của gia đình đó; không dùng nó thì phiên vẫn mở gia đình cũ (hoặc không gia đình nào).
   * Trả về null khi chưa nhận được: người dùng ở lại trang này (lúc đó đã đăng nhập nên thấy nút
   * "Chấp nhận lời mời" để thử lại); lời mời bị server từ chối dứt khoát thì tải lại lời mời để
   * trang nói đúng lý do thay vì để họ bấm mãi. Thử lại là an toàn kể cả khi lần trước server đã
   * nhận mà phản hồi không về tới đây: server trả lại token của gia đình đó cho chính người đã nhận.
   */
  const joinFamily = async (account: User, withOwnPassword: boolean): Promise<FamilySession | null> => {
    clearPendingInvite();
    const timeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
    const sentPassword = withOwnPassword && ownPasswordNeeded && ownPasswordReady(ownPassword) ? ownPassword : undefined;
    try {
      return await api.post<FamilySession>(
        `/invites/accept/${token}`, sentPassword ? ownPasswordBody(sentPassword) : undefined, timeout.signal,
      );
    } catch (err: unknown) {
      // Phải đặt mật khẩu mới trước: không phải lỗi, ô đặt mật khẩu hiện ra và tự giải thích.
      // Đã gửi mật khẩu mà vẫn bị đòi (mật khẩu vừa bị đổi ở nơi khác) thì báo như một lỗi thường.
      if (needsOwnPassword(err)) {
        setOwnPasswordNeeded(true);
        // Vừa đăng nhập bằng mật khẩu ngay trên trang này: điền sẵn ô "mật khẩu hiện tại"
        setOwnPassword(p => (p.current || mode !== 'login' ? p : { ...p, current: password }));
        if (!sentPassword) return null;
      }
      console.error('[join] Chưa nhận được lời mời', err);
      const timedOut = err instanceof DOMException && err.name === 'AbortError';
      const reason = timedOut ? 'Máy chủ phản hồi quá chậm' : err instanceof Error && err.message ? err.message : 'Đã xảy ra lỗi';
      // Chỉ khi server TỪ CHỐI (4xx) mới chắc là chưa nhận. Mất mạng, quá giờ, phản hồi không đọc
      // được, hay lỗi 5xx (proxy / máy chủ hỏng sau khi đã ghi xong) thì không biết đã nhận hay chưa.
      const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
      // Để lại cờ cho màn hình đăng nhập nhắc lại (toast tự tắt sau vài giây), xem lib/ownPassword
      if (sentPassword && !refused) {
        rememberPasswordMaybeChanged(account.email);
        // Nếu phiên bị thu hồi, biểu mẫu đăng nhập của trang này hiện lại: đừng để sẵn trong đó
        // mật khẩu vừa gõ lúc nãy, giờ có thể đã là mật khẩu cũ
        setPassword('');
      }
      showToast(refused
        ? `Chưa nhận được lời mời: ${reason}`
        : sentPassword
          // Nếu server đã nhận thì mật khẩu cũng đã đổi và phiên này hết hiệu lực: lần thử lại sẽ
          // đưa về trang đăng nhập, phải nói trước là dùng mật khẩu nào.
          ? `Chưa rõ lời mời đã được nhận hay chưa (${reason}). Hãy thử lại; nếu bị đưa về trang đăng nhập, hãy đăng nhập bằng mật khẩu mới vừa đặt rồi mở lại link mời.`
          : `Chưa rõ lời mời đã được nhận hay chưa (${reason}). Hãy bấm "Chấp nhận lời mời" để thử lại.`, 'error');
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) retryPreview();
      return null;
    } finally {
      timeout.cancel();
    }
  };

  /** Vừa đăng ký / đăng nhập ở trang này: chưa có dữ liệu của gia đình nào trong bộ nhớ, vào thẳng. */
  const acceptInvite = async (authToken: string, userObj: User) => {
    // login() làm trang đổi ngay sang nhánh "đã đăng nhập" có nút "Chấp nhận lời mời": khoá nút đó
    // trong lúc yêu cầu nhận đang chạy, kẻo bấm thêm lần nữa.
    setAccepting(true);
    // Vừa đăng nhập: cặp mật khẩu còn nhớ từ một phiên trước trên trang này (phiên đó có thể đã
    // đổi mật khẩu xong rồi bị thu hồi) không còn đúng nữa. Gửi lại nó thì "mật khẩu hiện tại"
    // sai, bị tính là một lần đoán mật khẩu, và người đã ở trong gia đình bị giữ lại ở ô đặt mật
    // khẩu. Lần gọi đầu sau khi đăng nhập luôn KHÔNG kèm mật khẩu: đã nhận lời mời rồi thì server
    // trả token ngay, chưa nhận thì server đòi và ô đặt mật khẩu hiện lại từ đầu.
    setOwnPasswordNeeded(false);
    setOwnPassword(EMPTY_OWN_PASSWORD);
    try {
      login(authToken, userObj);
      // userObj chứ không phải `user` của context: state chưa kịp đổi trong lần vẽ này
      const joined = await joinFamily(userObj, false);
      if (!joined) return;
      login(joined.token, {
        ...userObj,
        role: joined.role,
        family_id: joined.family_id,
        family_name: joined.family_name,
        families: joined.families,
        is_server_admin: joined.is_server_admin,
      });
      showToast(joined.family_name ? `Bạn đã vào ${joined.family_name}` : `Đã kết nối với ${preview?.inviter_name}!`, 'success');
      navigate('/', { replace: true });
    } finally {
      setAccepting(false);
    }
  };

  const handleAcceptAsLoggedIn = async (e: FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setAccepting(true);
    try {
      const joined = await joinFamily(user, true);
      // Người đang đăng nhập có thể đang mở một gia đình khác trong tab này: tải lại cả trang với
      // token mới để không sót dữ liệu của gia đình cũ trong bộ nhớ (như khi đổi gia đình).
      if (joined) adoptFamilySession(joined);
    } finally {
      setAccepting(false);
    }
  };

  const handleRegister = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < REGISTER_PASSWORD_MIN_LENGTH) { showToast(`Mật khẩu tối thiểu ${REGISTER_PASSWORD_MIN_LENGTH} ký tự`, 'error'); return; }
    setSubmitting(true);
    try {
      const { token: authToken, user: userObj } = await api.post<{ token: string; user: User }>('/auth/register', {
        name, email, password,
      });
      await acceptInvite(authToken, userObj);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Đã xảy ra lỗi', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const { token: authToken, user: userObj } = await api.post<{ token: string; user: User }>('/auth/login', {
        email, password,
      });
      await acceptInvite(authToken, userObj);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Đã xảy ra lỗi', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const inputClass = 'w-full px-4 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 rounded-xl focus:outline-none focus:ring-2 focus:ring-amber-400 dark:focus:ring-amber-500 text-sm';
  // Đọc mỗi lần vẽ: cờ được đặt / bỏ ngoài React (lib/ownPassword), và trang vẽ lại khi đăng xuất
  const passwordNotice = passwordMaybeChangedNotice();

  if (previewLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-amber-50 to-orange-50 dark:from-gray-950 dark:to-gray-900">
        <div className="w-10 h-10 border-4 border-amber-400 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (previewFailure || !preview) {
    const retryable = previewFailure?.retryable ?? true;
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-amber-50 to-orange-50 dark:from-gray-950 dark:to-gray-900 p-4">
        <div role="alert" className="bg-white dark:bg-gray-900 rounded-3xl shadow-xl w-full max-w-sm p-8 text-center border border-gray-100 dark:border-gray-800">
          <AlertCircle size={40} className="text-red-400 mx-auto mb-4" />
          <h2 className="text-lg font-bold text-gray-800 dark:text-gray-100 mb-2">
            {previewFailure?.title ?? (retryable ? 'Chưa tải được lời mời' : 'Lời mời không hợp lệ')}
          </h2>
          <p className="text-gray-500 dark:text-gray-400 text-sm mb-6">{previewFailure?.message ?? 'Lỗi tải lời mời'}</p>
          {/* Người vừa bị từ chối đăng nhập Google/Facebook rồi quay về đây: lời mời hỏng không được
              che mất lý do đăng nhập thất bại, vì trang này là nơi duy nhất còn giữ lời nhắc đó */}
          {oauthNotice && (
            <p className="mb-6 px-4 py-3 rounded-xl text-sm text-left bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
              {oauthNotice}
            </p>
          )}
          <div className="flex flex-wrap justify-center gap-2">
            {retryable && (
              <button onClick={retryPreview}
                className="px-6 py-3 bg-amber-500 hover:bg-amber-600 text-white rounded-xl text-sm font-medium transition-colors">
                Thử lại
              </button>
            )}
            <Link to={user ? '/' : '/login'}
              className={retryable
                ? 'px-6 py-3 border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-200 rounded-xl text-sm font-medium transition-colors hover:bg-gray-50 dark:hover:bg-gray-800'
                : 'px-6 py-3 bg-amber-500 hover:bg-amber-600 text-white rounded-xl text-sm font-medium transition-colors'}>
              {user ? 'Về trang chủ' : 'Về trang đăng nhập'}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-amber-50 to-orange-50 dark:from-gray-950 dark:to-gray-900 flex items-center justify-center p-4">
      <div className="absolute top-4 right-4"><ThemeToggle /></div>

      <div className="bg-white dark:bg-gray-900 rounded-3xl shadow-xl w-full max-w-md border border-gray-100 dark:border-gray-800 overflow-hidden">
        {/* Invite info header */}
        <div className="bg-amber-50 dark:bg-amber-950/30 px-8 py-6 border-b border-amber-100 dark:border-amber-900/40">
          <div className="flex items-center gap-4">
            <Avatar src={preview!.inviter_avatar} name={preview!.inviter_name} size="lg" />
            <div className="min-w-0">
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-0.5">Lời mời vào</p>
              <p className="font-bold text-gray-800 dark:text-gray-100 truncate">{preview!.family_name}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate">từ {preview!.inviter_name}</p>
              {preview!.relation_type && (
                <p className="text-xs text-amber-700 dark:text-amber-400 mt-0.5">
                  Bạn là <strong>{preview!.relation_type}</strong> của họ
                </p>
              )}
            </div>
          </div>
          {preview!.message && (
            <p className="mt-3 text-sm text-gray-600 dark:text-gray-300 italic bg-white/60 dark:bg-gray-800/60 rounded-xl px-3 py-2">
              "{preview!.message}"
            </p>
          )}
          {(preview!.invitee_name || preview!.invitee_dob) && (
            <div className="mt-3 flex flex-wrap gap-2">
              {preview!.invitee_name && (
                <span className="text-xs bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 px-2 py-1 rounded-lg">
                  Tên gợi ý: {preview!.invitee_name}
                </span>
              )}
              {preview!.invitee_dob && (
                <span className="text-xs bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 px-2 py-1 rounded-lg">
                  Ngày sinh: {formatDate(preview!.invitee_dob)}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="px-8 py-6">
          {/* Nếu đã đăng nhập */}
          {user ? (
            <form onSubmit={handleAcceptAsLoggedIn} className="text-center space-y-4">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                Bạn đang đăng nhập với tài khoản <strong>{user.name}</strong>.
                Nhấn bên dưới để vào <strong>{preview!.family_name}</strong> và kết nối với {preview!.inviter_name}.
              </p>
              {ownPasswordNeeded && (
                <OwnPasswordField id="join-own-password" value={ownPassword} onChange={setOwnPassword} disabled={accepting} />
              )}
              <button type="submit" disabled={accepting || (ownPasswordNeeded && !ownPasswordReady(ownPassword))}
                className="w-full flex items-center justify-center gap-2 py-3 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white font-semibold rounded-xl transition-colors">
                <UserCheck size={18} />
                {accepting ? 'Đang kết nối...' : ownPasswordNeeded ? 'Đặt mật khẩu và vào gia đình' : 'Chấp nhận lời mời'}
              </button>
              <p className="text-xs text-gray-400 dark:text-gray-500">
                Hoặc{' '}
                <Link to="/" className="text-amber-500 hover:text-amber-600">về trang chủ</Link>
              </p>
            </form>
          ) : (
            <>
              <div className="text-center mb-6">
                <div className="w-12 h-12 bg-amber-500 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <GitBranch size={24} className="text-white" />
                </div>
                <h1 className="text-xl font-bold text-gray-800 dark:text-gray-100 break-words">Tham gia {preview!.family_name}</h1>
                <p className="text-gray-500 dark:text-gray-400 text-sm mt-1">Đăng ký hoặc đăng nhập để vào gia đình này</p>
              </div>

              {oauthNotice && (
                <div role="alert" className="mb-5 px-4 py-3 rounded-xl text-sm bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
                  {oauthNotice}
                </div>
              )}
              {/* Bị đăng xuất ngay sau khi gửi mật khẩu mới mà không nhận được phản hồi */}
              {passwordNotice && (
                <div role="alert" className="mb-5 px-4 py-3 rounded-xl text-sm bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
                  {passwordNotice}
                </div>
              )}

              {/* Tab switch */}
              <div className="flex rounded-xl bg-gray-100 dark:bg-gray-800 p-1 mb-5">
                <button onClick={() => setMode('register')}
                  className={`flex-1 py-2 text-sm font-medium rounded-lg transition-colors ${mode === 'register' ? 'bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'}`}>
                  Đăng ký mới
                </button>
                <button onClick={() => setMode('login')}
                  className={`flex-1 py-2 text-sm font-medium rounded-lg transition-colors ${mode === 'login' ? 'bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'}`}>
                  Đã có tài khoản
                </button>
              </div>

              {mode === 'register' ? (
                <form onSubmit={handleRegister} className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Họ và tên</label>
                    <input type="text" value={name} onChange={e => setName(e.target.value)} required
                      placeholder={preview!.invitee_name ?? 'Nguyễn Văn A'} className={inputClass} />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Email</label>
                    <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
                      placeholder="ten@email.com" className={inputClass} />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Mật khẩu</label>
                    <div className="relative">
                      <input type={showPw ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} required
                        placeholder={`Tối thiểu ${REGISTER_PASSWORD_MIN_LENGTH} ký tự`} className={`${inputClass} pr-11`} />
                      <button type="button" onClick={() => setShowPw(s => !s)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
                        {showPw ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </div>
                  <button type="submit" disabled={submitting}
                    className="w-full py-3 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white font-semibold rounded-xl transition-colors text-sm">
                    {submitting ? 'Đang đăng ký...' : 'Đăng ký và kết nối'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleLogin} className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Email</label>
                    <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
                      placeholder="ten@email.com" className={inputClass} />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Mật khẩu</label>
                    <div className="relative">
                      <input type={showPw ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} required
                        placeholder="Mật khẩu" className={`${inputClass} pr-11`} />
                      <button type="button" onClick={() => setShowPw(s => !s)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
                        {showPw ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </div>
                  <button type="submit" disabled={submitting}
                    className="w-full py-3 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white font-semibold rounded-xl transition-colors text-sm">
                    {submitting ? 'Đang đăng nhập...' : 'Đăng nhập và kết nối'}
                  </button>
                </form>
              )}

              {/* OAuth */}
              <div className="mt-5 space-y-3">
                <div className="relative">
                  <div className="absolute inset-0 flex items-center">
                    <div className="w-full border-t border-gray-200 dark:border-gray-700" />
                  </div>
                  <div className="relative flex justify-center text-xs">
                    <span className="px-3 bg-white dark:bg-gray-900 text-gray-400 dark:text-gray-500">hoặc</span>
                  </div>
                </div>

                <a href={oauthLink('google')} onClick={rememberInviteForOAuth}
                  className="flex items-center justify-center gap-3 w-full py-3 px-4 border border-gray-200 dark:border-gray-700 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors min-h-[48px]">
                  <GoogleIcon /> Tiếp tục với Google
                </a>
                <a href={oauthLink('facebook')} onClick={rememberInviteForOAuth}
                  className="flex items-center justify-center gap-3 w-full py-3 px-4 border border-gray-200 dark:border-gray-700 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors min-h-[48px]">
                  <FacebookIcon /> Tiếp tục với Facebook
                </a>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
    </svg>
  );
}

function FacebookIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="#1877F2">
      <path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/>
    </svg>
  );
}

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { GitBranch, Eye, EyeOff } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import type { User } from '../types';
import { useToast } from '../components/ui/Toast';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { OAuthButtons } from '../components/auth/OAuthButtons';
import { takePendingInvite } from '../lib/pendingInvite';
import { EMAIL_IN_USE, emailInUseMessage } from '../lib/oauthErrors';
import { passwordMaybeChangedNotice } from '../lib/ownPassword';
import type { OAuthNoticeState } from '../lib/oauthErrors';
import { useSearchParams } from 'react-router-dom';

export function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const { login } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  // Đăng nhập Google/Facebook không thành (người dùng từ chối, hoặc máy chủ gặp lỗi khi xử lý kết
  // quả trả về — xem routes/oauth.ts): máy chủ đưa thẳng về đây kèm ?error=oauth_failed. Báo một lần rồi bỏ tham số khỏi địa chỉ để tải lại không báo nữa.
  // Nếu lần đăng nhập đó xuất phát từ một lời mời thì đưa về lại trang lời mời để thử lại; mã mời
  // tạm lấy ra là xoá, không để lại cho người đăng nhập sau trên cùng máy.
  //
  // ?error=email_in_use: máy chủ từ chối vì email của tài khoản Google/Facebook đó đã có tài khoản
  // khác ở đây. Lời nhắc nói rõ phải đăng nhập bằng cách nào nên hiện CỐ ĐỊNH trên trang (đọc một
  // lần từ địa chỉ lúc mở trang, giữ lại sau khi tham số bị bỏ), không dùng toast tự tắt.
  const oauthError = searchParams.get('error');
  const oauthFailed = oauthError === 'oauth_failed' || oauthError === EMAIL_IN_USE;
  const [emailInUseNotice] = useState(() => (
    searchParams.get('error') === EMAIL_IN_USE ? emailInUseMessage(searchParams.get('via')) : ''
  ));
  const oauthFailureHandled = useRef(false);
  useEffect(() => {
    if (!oauthFailed || oauthFailureHandled.current) return;
    oauthFailureHandled.current = true;
    if (!emailInUseNotice) showToast('Đăng nhập qua mạng xã hội thất bại', 'error');
    const pendingInvite = takePendingInvite();
    if (pendingInvite) {
      // Trang lời mời có sẵn ô đăng nhập: lời nhắc đi theo sang đó
      const state: OAuthNoticeState = { oauthNotice: emailInUseNotice || undefined };
      navigate(`/join?token=${encodeURIComponent(pendingInvite)}`, { replace: true, state });
    } else {
      navigate('/login', { replace: true });
    }
  }, [oauthFailed, emailInUseNotice, showToast, navigate]);

  const passwordNotice = passwordMaybeChangedNotice();

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const { token, user } = await api.post<{ token: string; user: User }>('/auth/login', { email, password });
      login(token, user); // cũng bỏ lời nhắc mật khẩu bên dưới nếu nó dành cho tài khoản này
      navigate('/');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Đăng nhập không thành công, hãy thử lại', 'error');
    } finally { setLoading(false); }
  };

  const inputClass = 'w-full px-4 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 rounded-xl focus:outline-none focus:ring-2 focus:ring-amber-400 dark:focus:ring-amber-500 text-sm';

  return (
    <div className="min-h-screen bg-gradient-to-br from-amber-50 to-orange-50 dark:from-gray-950 dark:to-gray-900 flex items-center justify-center p-4">
      <div className="absolute top-4 right-4"><ThemeToggle /></div>
      <div className="bg-white dark:bg-gray-900 rounded-3xl shadow-xl w-full max-w-md p-8 border border-gray-100 dark:border-gray-800">
        <div className="text-center mb-8">
          <div className="w-16 h-16 bg-amber-500 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <GitBranch size={32} className="text-white" />
          </div>
          <h1 className="text-2xl font-bold text-gray-800 dark:text-gray-100">Chào mừng trở lại</h1>
          <p className="text-gray-500 dark:text-gray-400 text-sm mt-1">Đăng nhập để kết nối với gia đình</p>
        </div>

        {emailInUseNotice && (
          <div role="alert" className="mb-5 px-4 py-3 rounded-xl text-sm bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
            {emailInUseNotice}
          </div>
        )}
        {/* Bị đưa về đây ngay sau khi gửi mật khẩu mới (vào / tạo gia đình) mà không nhận được
            phản hồi: nhắc dùng mật khẩu nào, cho tới khi đăng nhập được (xem lib/ownPassword) */}
        {passwordNotice && (
          <div role="alert" className="mb-5 px-4 py-3 rounded-xl text-sm bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
            {passwordNotice}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Email</label>
            <input type="email" value={email} onChange={e => setEmail(e.target.value)} required
              placeholder="ten@email.com" className={inputClass} />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Mật khẩu</label>
            <div className="relative">
              <input type={showPw ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} required
                placeholder="••••••••" className={`${inputClass} pr-11`} />
              <button type="button" onClick={() => setShowPw(s => !s)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 p-2 rounded-lg min-w-[40px] min-h-[40px] flex items-center justify-center">
                {showPw ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>
          <button type="submit" disabled={loading}
            className="w-full py-3 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white font-semibold rounded-xl transition-colors text-sm">
            {loading ? 'Đang đăng nhập...' : 'Đăng nhập'}
          </button>
        </form>

        <OAuthButtons label="Đăng nhập" />

        <p className="text-center text-sm text-gray-500 dark:text-gray-400 mt-6">
          Chưa có tài khoản?{' '}
          <Link to="/register" className="text-amber-500 hover:text-amber-600 font-medium">Đăng ký</Link>
        </p>
      </div>
    </div>
  );
}

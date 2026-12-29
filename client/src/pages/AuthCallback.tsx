import { useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, SESSION_LOAD_TIMEOUT_MS, timeoutSignal } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import type { User } from '../types';

// Trang trung gian: nhận token từ OAuth redirect, lưu vào localStorage rồi chuyển trang
export function AuthCallback() {
  const [params] = useSearchParams();
  const { login, logout } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    const token = params.get('token');
    const error = params.get('error');

    if (error || !token) {
      navigate('/login?error=oauth_failed', { replace: true });
      return;
    }

    // Lưu token tạm, fetch user info rồi login
    localStorage.setItem('giapha_token', token);
    // Có giới hạn chờ: máy chủ treo thì về trang đăng nhập kèm báo lỗi, không quay "Đang đăng nhập" mãi
    const timeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
    api.get<User>('/auth/me', timeout.signal)
      .then(async user => {
        timeout.cancel();
        // Nếu trước đó có pending invite (từ trang /join), tự động accept
        const pendingInvite = localStorage.getItem('pending_invite');
        if (pendingInvite) {
          localStorage.removeItem('pending_invite');
          try { await api.post(`/invites/accept/${pendingInvite}`); } catch { /* invite may already be accepted */ }
        }
        login(token, user);
        navigate('/', { replace: true });
      })
      .catch(err => {
        timeout.cancel();
        console.error('[auth] Đăng nhập qua Google/Facebook: không tải được thông tin tài khoản', err);
        // Qua logout() chứ không xoá thẳng localStorage: AuthProvider có thể đang chờ tải người
        // dùng theo chính token này, phải được báo để gỡ màn chờ.
        logout();
        navigate('/login?error=oauth_failed', { replace: true });
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-amber-50 to-orange-50 dark:from-gray-950 dark:to-gray-900">
      <div className="text-center">
        <div className="w-12 h-12 border-4 border-amber-400 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
        <p className="text-gray-500 dark:text-gray-400 text-sm">Đang đăng nhập...</p>
      </div>
    </div>
  );
}

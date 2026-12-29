import { useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, SESSION_LOAD_TIMEOUT_MS, timeoutSignal } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/ui/Toast';
import type { User } from '../types';

/** Câu lý do để ghép vào thông báo; yêu cầu bị huỷ vì quá giờ thì nói rõ là máy chủ chậm. */
function reasonOf(err: unknown): string {
  if (err instanceof DOMException && err.name === 'AbortError') return 'Máy chủ phản hồi quá chậm';
  return err instanceof Error && err.message ? err.message : 'Lỗi không xác định';
}

// Trang trung gian: nhận token từ OAuth redirect, lưu vào localStorage rồi chuyển trang
export function AuthCallback() {
  const [params] = useSearchParams();
  const { login, logout } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  useEffect(() => {
    const token = params.get('token');
    const error = params.get('error');

    if (error || !token) {
      navigate('/login?error=oauth_failed', { replace: true });
      return;
    }

    const finish = async () => {
      // Lưu token tạm để gọi /auth/me. Mọi bước chờ máy chủ ở trang này đều có giới hạn thời
      // gian: trang chỉ có vòng quay, treo là người dùng không còn lối ra.
      localStorage.setItem('giapha_token', token);
      let user: User;
      const meTimeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
      try {
        user = await api.get<User>('/auth/me', meTimeout.signal);
      } catch (err) {
        console.error('[auth] Đăng nhập qua Google/Facebook: không tải được thông tin tài khoản', err);
        // Qua logout() chứ không xoá thẳng localStorage: AuthProvider có thể đang chờ tải người
        // dùng theo chính token này, phải được báo để gỡ màn chờ.
        logout();
        // Google/Facebook đã xác nhận xong, hỏng ở phía máy chủ của mình: nói đúng lý do thay vì
        // "đăng nhập qua mạng xã hội thất bại" (không kèm ?error để trang đăng nhập khỏi báo thêm).
        showToast(`Chưa đăng nhập được: ${reasonOf(err)}`, 'error');
        navigate('/login', { replace: true });
        return;
      } finally {
        meTimeout.cancel();
      }

      login(token, user);

      // Đi từ trang /join sang: nhận luôn lời mời. Mã mời chỉ dành cho lần đăng nhập này nên xoá
      // ngay, kẻo người đăng nhập sau trên cùng máy vô tình nhận lời mời của người khác.
      const pendingInvite = localStorage.getItem('pending_invite');
      if (!pendingInvite) {
        navigate('/', { replace: true });
        return;
      }
      localStorage.removeItem('pending_invite');
      const inviteTimeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
      try {
        await api.post(`/invites/accept/${pendingInvite}`, undefined, inviteTimeout.signal);
        showToast('Đã kết nối theo lời mời', 'success');
        navigate('/', { replace: true });
      } catch (err) {
        console.error('[auth] Đã đăng nhập nhưng chưa nhận được lời mời', err);
        showToast(`Đã đăng nhập, nhưng chưa nhận được lời mời: ${reasonOf(err)}`, 'error');
        // Về lại trang lời mời: còn hiệu lực thì bấm nhận lại được, hết thì trang đó nói rõ lý do
        navigate(`/join?token=${encodeURIComponent(pendingInvite)}`, { replace: true });
      } finally {
        inviteTimeout.cancel();
      }
    };
    void finish();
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

import { useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, SESSION_LOAD_TIMEOUT_MS, timeoutSignal } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import type { FamilySession } from '../contexts/AuthContext';
import { useToast } from '../components/ui/Toast';
import { takePendingInvite } from '../lib/pendingInvite';
import { reauthErrorMessage, takeReauthReturn } from '../lib/reauth';
import { needsOwnPassword } from '../lib/ownPassword';
import type { OwnPasswordState } from '../lib/ownPassword';
import type { User } from '../types';

/** Câu lý do để ghép vào thông báo; yêu cầu bị huỷ vì quá giờ thì nói rõ là máy chủ chậm. */
function reasonOf(err: unknown): string {
  if (err instanceof DOMException && err.name === 'AbortError') return 'Máy chủ phản hồi quá chậm';
  return err instanceof Error && err.message ? err.message : 'Lỗi không xác định';
}

// Trang trung gian: nhận token từ OAuth redirect, lưu vào localStorage rồi chuyển trang.
// Cũng là nơi luồng xác thực lại (lib/reauth) quay về: `reauth=1` kèm token mới khi thành công,
// `reauth_error=<mã>` khi không thành. Cả hai đều đưa người dùng về trang họ đã bấm nút (Quản lý
// gia đình hoặc Quản trị máy chủ).
export function AuthCallback() {
  const [params] = useSearchParams();
  const { login, logout } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const started = useRef(false);

  useEffect(() => {
    // Chạy đúng một lần cho mỗi lần mở trang: các bước dưới đây tiêu thụ mã mời và điều hướng,
    // chạy lặp (StrictMode gọi effect hai lần khi dev) thì lần sau sẽ giẫm lên kết quả lần trước.
    if (started.current) return;
    started.current = true;

    const token = params.get('token');
    const error = params.get('error');

    // Đi từ trang /join sang thì có mã mời gửi kèm (xem lib/pendingInvite). Mã chỉ dành cho lần
    // đăng nhập này nên lấy ra là xoá, DÙ đăng nhập thành hay hỏng: để sót lại thì người đăng nhập
    // sau trên cùng máy sẽ vô tình nhận lời mời của người khác. Hỏng ở bước nào cũng đưa về trang
    // lời mời để tự thử lại.
    // Xác thực lại không dính tới lời mời nào, nhưng mã sót lại vẫn phải xoá vì cùng lý do.
    const takenInvite = takePendingInvite();
    const reauthError = params.get('reauth_error');
    const isReauth = params.get('reauth') === '1';
    const reauthPage = takeReauthReturn(); // lấy ra là xoá, dù lần này có phải xác thực lại hay không

    if (reauthError) {
      // Phiên đăng nhập đang có vẫn nguyên: chỉ báo lý do rồi về lại nơi bấm xác thực
      showToast(reauthErrorMessage(reauthError), 'error');
      navigate(reauthPage, { replace: true });
      return;
    }

    const pendingInvite = isReauth ? null : takenInvite;
    const invitePage = pendingInvite ? `/join?token=${encodeURIComponent(pendingInvite)}` : null;

    if (error || !token) {
      if (invitePage) {
        showToast('Đăng nhập qua mạng xã hội thất bại', 'error');
        navigate(invitePage, { replace: true });
      } else {
        navigate('/login?error=oauth_failed', { replace: true }); // trang đăng nhập tự báo lỗi này
      }
      return;
    }

    const finish = async () => {
      // Xác thực lại khi đang đăng nhập: token mới chỉ được thay phiên đang dùng SAU KHI tải được
      // người dùng theo nó. Hỏng ở bước này thì phiên cũ còn nguyên, không ai bị đăng xuất, và
      // AuthProvider (đang tải người dùng theo token cũ) không bị token đổi qua đổi lại làm kẹt
      // màn chờ.
      const keepSession = isReauth && !!localStorage.getItem('giapha_token');
      // Đăng nhập: lưu token tạm để gọi /auth/me. Mọi bước chờ máy chủ ở trang này đều có giới
      // hạn thời gian: trang chỉ có vòng quay, treo là người dùng không còn lối ra.
      if (!keepSession) localStorage.setItem('giapha_token', token);
      let user: User;
      const meTimeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
      try {
        user = keepSession
          ? await api.getAs<User>('/auth/me', token, meTimeout.signal)
          : await api.get<User>('/auth/me', meTimeout.signal);
      } catch (err) {
        console.error('[auth] Đăng nhập qua Google/Facebook: không tải được thông tin tài khoản', err);
        if (keepSession) {
          showToast(`Chưa xác thực lại được: ${reasonOf(err)}`, 'error');
          navigate(reauthPage, { replace: true });
          return;
        }
        // Qua logout() chứ không xoá thẳng localStorage: AuthProvider có thể đang chờ tải người
        // dùng theo chính token này, phải được báo để gỡ màn chờ.
        logout();
        // Google/Facebook đã xác nhận xong, hỏng ở phía máy chủ của mình: nói đúng lý do thay vì
        // "đăng nhập qua mạng xã hội thất bại" (không kèm ?error để trang đăng nhập khỏi báo thêm).
        showToast(`Chưa đăng nhập được: ${reasonOf(err)}`, 'error');
        navigate(invitePage ?? '/login', { replace: true });
        return;
      } finally {
        meTimeout.cancel();
      }

      login(token, user);

      if (isReauth) {
        showToast('Đã xác thực lại. Bạn có 10 phút để thực hiện thao tác.', 'success');
        navigate(reauthPage, { replace: true });
        return;
      }
      if (!pendingInvite || !invitePage) {
        navigate('/', { replace: true });
        return;
      }
      const inviteTimeout = timeoutSignal(SESSION_LOAD_TIMEOUT_MS);
      try {
        // Nhận lời mời = vào gia đình của người mời. Gia đình đang mở nằm trong token nên server
        // trả token mới của gia đình đó: dùng nó để mở đúng gia đình vừa vào.
        const joined = await api.post<FamilySession>(`/invites/accept/${pendingInvite}`, undefined, inviteTimeout.signal);
        login(joined.token, {
          ...user,
          role: joined.role,
          family_id: joined.family_id,
          family_name: joined.family_name,
          families: joined.families,
          is_server_admin: joined.is_server_admin,
        });
        showToast(joined.family_name ? `Bạn đã vào ${joined.family_name}` : 'Đã kết nối theo lời mời', 'success');
        navigate('/', { replace: true });
      } catch (err) {
        // Tài khoản phải đặt mật khẩu mới trước khi vào gia đình khác: không phải lỗi, trang lời
        // mời mở sẵn ô đặt mật khẩu và tự giải thích (xem lib/ownPassword)
        if (needsOwnPassword(err)) {
          const state: OwnPasswordState = { ownPasswordRequired: true };
          navigate(invitePage, { replace: true, state });
          return;
        }
        console.error('[auth] Đã đăng nhập nhưng chưa nhận được lời mời', err);
        showToast(`Đã đăng nhập, nhưng chưa nhận được lời mời: ${reasonOf(err)}`, 'error');
        // Về lại trang lời mời: còn hiệu lực thì bấm nhận lại được, hết thì trang đó nói rõ lý do
        navigate(invitePage, { replace: true });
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

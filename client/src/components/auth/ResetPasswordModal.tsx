import { useState } from 'react';
import type { FormEvent } from 'react';
import { Modal } from '../ui/Modal';
import { api } from '../../lib/api';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../ui/Toast';

interface Props {
  /** Thành viên cần đặt lại mật khẩu; null thì hộp thoại đóng. */
  member: { id: string; name: string } | null;
  onClose: () => void;
}

const MIN_LENGTH = 8;

/** Quản trị viên đặt mật khẩu mới cho thành viên quên mật khẩu, rồi tự gửi mật khẩu đó cho họ. */
export function ResetPasswordModal({ member, onClose }: Props) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [password, setPassword] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Admin chỉ đăng nhập bằng Google/Facebook không có mật khẩu: server đòi phiên vừa đăng nhập
  const needsAdminPassword = !!user?.has_password;

  const close = () => {
    // Đang gửi thì không cho đóng: nếu đóng rồi mở cho người khác, kết quả của yêu cầu cũ sẽ
    // đóng hoặc báo lỗi nhầm vào hộp thoại của người mới.
    if (loading) return;
    setPassword(''); setAdminPassword(''); setError('');
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!member || loading) return;
    if (password.length < MIN_LENGTH) { setError(`Mật khẩu mới phải có ít nhất ${MIN_LENGTH} ký tự`); return; }
    setError('');
    setLoading(true);
    try {
      await api.post('/auth/reset-password', {
        user_id: member.id,
        new_password: password,
        admin_password: needsAdminPassword ? adminPassword : undefined,
      });
      showToast(`Đã đặt lại mật khẩu cho ${member.name}. Hãy gửi mật khẩu mới cho họ.`, 'success');
      setPassword(''); setAdminPassword('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không đặt lại được mật khẩu, hãy thử lại');
    } finally {
      setLoading(false);
    }
  };

  const inputClass = 'w-full px-3 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 min-h-[48px]';
  const labelClass = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5';

  return (
    <Modal open={!!member} onClose={close} title={`Đặt lại mật khẩu cho ${member?.name ?? ''}`} size="sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-xl text-xs text-amber-700 dark:text-amber-300">
          {member?.name} sẽ bị đăng xuất khỏi mọi thiết bị và mật khẩu cũ không còn dùng được.
          Bạn cần tự gửi mật khẩu mới cho họ; khi đăng nhập họ sẽ được nhắc đổi lại.
        </div>

        {/* Ô mật khẩu của quản trị viên đứng TRƯỚC ô chữ thường: trình quản lý mật khẩu coi ô chữ
            ngay trước ô mật khẩu là tên đăng nhập, sẽ đề nghị lưu mật khẩu của thành viên vào đó. */}
        {needsAdminPassword && (
          <div>
            <label htmlFor="rp-admin" className={labelClass}>Mật khẩu của bạn (để xác nhận)</label>
            <input id="rp-admin" type="password" value={adminPassword} onChange={e => setAdminPassword(e.target.value)}
              autoComplete="current-password" required className={inputClass} />
          </div>
        )}

        <div>
          <label htmlFor="rp-new" className={labelClass}>Mật khẩu mới cho {member?.name} (≥ {MIN_LENGTH} ký tự)</label>
          {/* Hiện rõ chữ: quản trị viên phải đọc được để gửi cho thành viên */}
          <input id="rp-new" type="text" value={password} onChange={e => setPassword(e.target.value)}
            autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off"
            required minLength={MIN_LENGTH}
            placeholder="Mật khẩu để gửi cho thành viên" className={inputClass} />
        </div>

        {!needsAdminPassword && (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Tài khoản của bạn đăng nhập bằng Google/Facebook nên không có mật khẩu để xác nhận:
            thao tác này chỉ làm được trong 10 phút sau khi bạn đăng nhập.
          </p>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <button type="submit" disabled={loading || password.length < MIN_LENGTH || (needsAdminPassword && !adminPassword)}
          className="w-full py-3.5 bg-amber-500 hover:bg-amber-600 active:bg-amber-700 disabled:opacity-50 text-white font-medium rounded-xl text-sm transition-colors min-h-[52px] touch-manipulation">
          {loading ? 'Đang đặt lại...' : 'Đặt lại mật khẩu'}
        </button>
      </form>
    </Modal>
  );
}

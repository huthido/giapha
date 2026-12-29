import { useState } from 'react';
import type { FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { api } from '../../lib/api';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../ui/Toast';
import { ReauthNotice } from './ReauthNotice';

interface Props {
  /** Thành viên sắp bị xoá tài khoản; null thì hộp thoại đóng. */
  member: { id: string; name: string } | null;
  onClose: () => void;
  onDeleted: (id: string) => void;
}

/** Xác nhận xoá tài khoản: quản trị viên phải nhập lại mật khẩu của chính mình. */
export function DeleteMemberModal({ member, onClose, onDeleted }: Props) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [adminPassword, setAdminPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Admin chỉ đăng nhập bằng Google/Facebook không có mật khẩu: server đòi xác thực lại với nhà cung cấp
  const needsAdminPassword = !!user?.has_password;

  const close = () => {
    if (loading) return; // đang gửi: kết quả về sau không được rơi vào hộp thoại của người khác
    setAdminPassword(''); setError('');
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!member || loading) return;
    setError('');
    setLoading(true);
    try {
      await api.delete(`/users/${member.id}`, {
        admin_password: needsAdminPassword ? adminPassword : undefined,
      });
      onDeleted(member.id);
      showToast(`Đã xóa tài khoản ${member.name}`, 'success');
      setAdminPassword('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không xoá được tài khoản, hãy thử lại');
    } finally {
      setLoading(false);
    }
  };

  const inputClass = 'w-full px-3 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-red-400 min-h-[48px]';

  return (
    <Modal open={!!member} onClose={close} title={`Xoá tài khoản ${member?.name ?? ''}`} size="sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="p-3 bg-red-50 dark:bg-red-950/40 rounded-xl text-xs text-red-700 dark:text-red-300">
          Thao tác này không thể hoàn tác. Bài viết, tin nhắn và ảnh của {member?.name} sẽ bị xoá;
          hồ sơ người thân, sự kiện chung và nhánh do họ tạo được chuyển cho bạn quản lý.
        </div>

        {needsAdminPassword ? (
          <div>
            <label htmlFor="dm-admin" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Mật khẩu của bạn (để xác nhận)
            </label>
            <input id="dm-admin" type="password" value={adminPassword} onChange={e => setAdminPassword(e.target.value)}
              autoComplete="current-password" required autoFocus className={inputClass} />
          </div>
        ) : (
          <ReauthNotice />
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <button type="submit" disabled={loading || (needsAdminPassword && !adminPassword)}
          className="w-full flex items-center justify-center gap-2 py-3.5 bg-red-600 hover:bg-red-700 active:bg-red-800 disabled:opacity-50 text-white font-medium rounded-xl text-sm transition-colors min-h-[52px] touch-manipulation">
          <Trash2 size={15} /> {loading ? 'Đang xoá...' : 'Xoá tài khoản'}
        </button>
      </form>
    </Modal>
  );
}

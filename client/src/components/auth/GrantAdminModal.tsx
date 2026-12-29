import { useState } from 'react';
import type { FormEvent } from 'react';
import { Shield } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { api } from '../../lib/api';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../ui/Toast';

interface Props {
  /** Thành viên sắp được cấp quyền admin; null thì hộp thoại đóng. */
  member: { id: string; name: string } | null;
  onClose: () => void;
  onGranted: (id: string) => void;
}

/** Xác nhận cấp quyền admin: quản trị viên phải nhập lại mật khẩu của chính mình. */
export function GrantAdminModal({ member, onClose, onGranted }: Props) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [adminPassword, setAdminPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Admin chỉ đăng nhập bằng Google/Facebook không có mật khẩu: server đòi phiên vừa đăng nhập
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
      await api.put(`/users/${member.id}/role`, {
        role: 'admin',
        admin_password: needsAdminPassword ? adminPassword : undefined,
      });
      onGranted(member.id);
      showToast(`Đã cấp quyền admin cho ${member.name}`, 'success');
      setAdminPassword('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không cấp được quyền, hãy thử lại');
    } finally {
      setLoading(false);
    }
  };

  const inputClass = 'w-full px-3 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 min-h-[48px]';

  return (
    <Modal open={!!member} onClose={close} title={`Cấp quyền admin cho ${member?.name ?? ''}`} size="sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-xl text-xs text-amber-700 dark:text-amber-300">
          {member?.name} sẽ có toàn quyền quản lý: sửa mọi hồ sơ, xoá tài khoản, cấp quyền admin
          và đặt lại mật khẩu của mọi thành viên.
        </div>

        {needsAdminPassword && (
          <div>
            <label htmlFor="ga-admin" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Mật khẩu của bạn (để xác nhận)
            </label>
            <input id="ga-admin" type="password" value={adminPassword} onChange={e => setAdminPassword(e.target.value)}
              autoComplete="current-password" required autoFocus className={inputClass} />
          </div>
        )}

        {!needsAdminPassword && (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Tài khoản của bạn đăng nhập bằng Google/Facebook nên không có mật khẩu để xác nhận:
            thao tác này chỉ làm được trong 10 phút sau khi bạn đăng nhập.
          </p>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <button type="submit" disabled={loading || (needsAdminPassword && !adminPassword)}
          className="w-full flex items-center justify-center gap-2 py-3.5 bg-amber-500 hover:bg-amber-600 active:bg-amber-700 disabled:opacity-50 text-white font-medium rounded-xl text-sm transition-colors min-h-[52px] touch-manipulation">
          <Shield size={15} /> {loading ? 'Đang cấp quyền...' : 'Cấp quyền admin'}
        </button>
      </form>
    </Modal>
  );
}

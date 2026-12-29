import { useState } from 'react';
import type { FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { api } from '../../lib/api';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../ui/Toast';

interface Props {
  open: boolean;
  onClose: () => void;
}

const MIN_LENGTH = 8;

/** Chủ tài khoản tự đổi mật khẩu. Đổi xong, mọi thiết bị khác đang đăng nhập bị đăng xuất. */
export function ChangePasswordModal({ open, onClose }: Props) {
  const { user, login } = useAuth();
  const { showToast } = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const close = () => {
    setCurrent(''); setNext(''); setConfirm(''); setError(''); setShow(false);
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!user || loading) return;
    if (next.length < MIN_LENGTH) { setError(`Mật khẩu mới phải có ít nhất ${MIN_LENGTH} ký tự`); return; }
    if (next !== confirm) { setError('Hai lần nhập mật khẩu mới không giống nhau'); return; }
    if (next === current) { setError('Mật khẩu mới phải khác mật khẩu hiện tại'); return; }
    setError('');
    setLoading(true);
    try {
      const { token } = await api.post<{ token: string }>('/auth/change-password', {
        current_password: current,
        new_password: next,
      });
      // Token cũ đã hết hiệu lực cùng lúc với mật khẩu cũ: dùng ngay token mới cho phiên này
      login(token, { ...user, must_change_password: 0 });
      showToast('Đã đổi mật khẩu. Các thiết bị khác sẽ phải đăng nhập lại.', 'success');
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không đổi được mật khẩu, hãy thử lại');
    } finally {
      setLoading(false);
    }
  };

  const inputClass = 'w-full px-3 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 min-h-[48px]';
  const labelClass = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5';
  const type = show ? 'text' : 'password';

  return (
    <Modal open={open} onClose={close} title="Đổi mật khẩu" size="sm">
      <form onSubmit={handleSubmit} className="space-y-4">
        {!!user?.must_change_password && (
          <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-xl text-xs text-amber-700 dark:text-amber-300">
            Mật khẩu hiện tại là mật khẩu bạn được gửi (từ người tạo hồ sơ hoặc quản trị viên). Sau khi đổi, mật khẩu cũ không còn
            dùng được và mọi thiết bị khác đang đăng nhập sẽ bị đăng xuất. Nếu bạn chưa biết mật khẩu đó
            (ví dụ bạn vào bằng Google hoặc Facebook), hãy nhờ quản trị viên đặt lại mật khẩu.
          </div>
        )}

        <div>
          <label htmlFor="cp-current" className={labelClass}>Mật khẩu hiện tại</label>
          <div className="relative">
            <input id="cp-current" type={type} value={current} onChange={e => setCurrent(e.target.value)}
              autoComplete="current-password" required className={`${inputClass} pr-11`} />
            <button type="button" onClick={() => setShow(s => !s)}
              aria-label={show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 p-2 rounded-lg min-w-[40px] min-h-[40px] flex items-center justify-center">
              {show ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
        </div>

        <div>
          <label htmlFor="cp-new" className={labelClass}>Mật khẩu mới (≥ {MIN_LENGTH} ký tự)</label>
          <input id="cp-new" type={type} value={next} onChange={e => setNext(e.target.value)}
            autoComplete="new-password" required minLength={MIN_LENGTH} className={inputClass} />
        </div>

        <div>
          <label htmlFor="cp-confirm" className={labelClass}>Nhập lại mật khẩu mới</label>
          <input id="cp-confirm" type={type} value={confirm} onChange={e => setConfirm(e.target.value)}
            autoComplete="new-password" required className={inputClass} />
        </div>

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <button type="submit" disabled={loading || !current || !next || !confirm}
          className="w-full py-3.5 bg-amber-500 hover:bg-amber-600 active:bg-amber-700 disabled:opacity-50 text-white font-medium rounded-xl text-sm transition-colors min-h-[52px] touch-manipulation">
          {loading ? 'Đang đổi...' : 'Đổi mật khẩu'}
        </button>
      </form>
    </Modal>
  );
}

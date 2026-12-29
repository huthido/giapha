import { useState } from 'react';
import { UserMinus } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { api } from '../../lib/api';
import { useToast } from '../ui/Toast';

interface Props {
  /** Thành viên sắp bị gỡ khỏi gia đình đang mở; null thì hộp thoại đóng. */
  member: { id: string; name: string } | null;
  familyName: string;
  onClose: () => void;
  onRemoved: (id: string) => void;
}

/**
 * Xác nhận GỠ một người khỏi gia đình đang mở. Khác với xoá tài khoản: tài khoản của họ còn
 * nguyên (kể cả ở các gia đình khác), và có thể mời họ vào lại.
 */
export function RemoveMemberModal({ member, familyName, onClose, onRemoved }: Props) {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const close = () => {
    if (loading) return; // đang gửi: kết quả về sau không được rơi vào hộp thoại của người khác
    setError('');
    onClose();
  };

  const remove = async () => {
    if (!member || loading) return;
    setError('');
    setLoading(true);
    try {
      await api.delete(`/users/${member.id}/membership`);
      onRemoved(member.id);
      showToast(`Đã gỡ ${member.name} khỏi gia đình`, 'success');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không gỡ được thành viên, hãy thử lại');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal open={!!member} onClose={close} title={`Gỡ ${member?.name ?? ''} khỏi gia đình`} size="sm">
      <div className="space-y-4">
        <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-xl text-xs text-amber-800 dark:text-amber-200 space-y-1.5">
          <p>
            {member?.name} sẽ không còn xem được gì của {familyName || 'gia đình này'}. Vị trí và các quan hệ của họ
            trên cây gia phả bị xoá.
          </p>
          <p>Bài viết, ảnh và tin nhắn họ đã đăng vẫn ở lại. Tài khoản của họ còn nguyên, bạn có thể mời họ vào lại.</p>
        </div>

        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}

        <div className="flex gap-2">
          <button type="button" onClick={close} disabled={loading}
            className="flex-1 py-3 border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-200 rounded-xl text-sm font-medium min-h-[48px] hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
            Thôi
          </button>
          <button type="button" onClick={() => void remove()} disabled={loading}
            className="flex-1 flex items-center justify-center gap-2 py-3 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white rounded-xl text-sm font-medium min-h-[48px] touch-manipulation">
            <UserMinus size={15} /> {loading ? 'Đang gỡ...' : 'Gỡ khỏi gia đình'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

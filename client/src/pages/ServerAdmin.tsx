import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Shield, Trash2, Users } from 'lucide-react';
import { api, LIST_LOAD_TIMEOUT_MS, isTimeoutError, timeoutSignal } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/ui/Toast';
import { Modal } from '../components/ui/Modal';
import { ReauthNotice } from '../components/auth/ReauthNotice';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { formatDate } from '../lib/utils';

/** Đúng những gì quản trị máy chủ được biết về một gia đình: tên, số thành viên, ngày tạo. */
interface FamilyRow {
  id: string;
  name: string;
  member_count: number;
  created_at: string;
}

function DeleteFamilyModal({ family, onClose, onDeleted }: {
  family: FamilyRow | null;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [confirmName, setConfirmName] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const needsPassword = !!user?.has_password;

  const close = () => {
    if (loading) return;
    setConfirmName(''); setPassword(''); setError('');
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!family || loading) return;
    setError('');
    setLoading(true);
    try {
      await api.delete(`/server-admin/families/${family.id}`, {
        confirm_name: confirmName,
        admin_password: needsPassword ? password : undefined,
      });
      onDeleted(family.id);
      showToast(`Đã xoá gia đình ${family.name}`, 'success');
      setConfirmName(''); setPassword('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không xoá được gia đình, hãy thử lại');
    } finally {
      setLoading(false);
    }
  };

  const inputClass = 'w-full px-3 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-red-400 min-h-[48px]';
  const nameMatches = !!family && confirmName.trim() === family.name;

  return (
    <Modal open={!!family} onClose={close} title="Xoá cả gia đình" size="sm">
      <form onSubmit={submit} className="space-y-4">
        <div className="p-3 bg-red-50 dark:bg-red-950/40 rounded-xl text-xs text-red-700 dark:text-red-300 space-y-1.5">
          <p>
            Thao tác này không thể hoàn tác. Toàn bộ cây gia phả, bài viết, ảnh, sự kiện và tin nhắn của
            gia đình <strong>{family?.name}</strong> ({family?.member_count} thành viên) sẽ bị xoá.
          </p>
          <p>Tài khoản của các thành viên vẫn còn; họ trở về trạng thái chưa có gia đình.</p>
        </div>

        <div>
          <label htmlFor="df-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
            Gõ lại tên gia đình để xác nhận
          </label>
          <input id="df-name" value={confirmName} onChange={e => setConfirmName(e.target.value)}
            autoComplete="off" required autoFocus placeholder={family?.name} className={inputClass} />
        </div>

        {needsPassword ? (
          <div>
            <label htmlFor="df-password" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
              Mật khẩu của bạn
            </label>
            <input id="df-password" type="password" value={password} onChange={e => setPassword(e.target.value)}
              autoComplete="current-password" required className={inputClass} />
          </div>
        ) : (
          <ReauthNotice />
        )}

        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}

        <button type="submit" disabled={loading || !nameMatches || (needsPassword && !password)}
          className="w-full flex items-center justify-center gap-2 py-3.5 bg-red-600 hover:bg-red-700 active:bg-red-800 disabled:opacity-50 text-white font-medium rounded-xl text-sm transition-colors min-h-[52px] touch-manipulation">
          <Trash2 size={15} /> {loading ? 'Đang xoá...' : 'Xoá gia đình này'}
        </button>
      </form>
    </Modal>
  );
}

/**
 * Trang của quản trị máy chủ. Quyền này chỉ để trông coi máy chủ: biết có những gia đình nào và
 * xoá cả một gia đình. Không xem được nội dung của gia đình nào từ đây.
 */
export function ServerAdmin() {
  const [families, setFamilies] = useState<FamilyRow[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [target, setTarget] = useState<FamilyRow | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError('');
    const timeout = timeoutSignal(LIST_LOAD_TIMEOUT_MS);
    api.get<FamilyRow[]>('/server-admin/families', timeout.signal)
      .then(setFamilies)
      .catch(err => {
        console.error('[server-admin] Không tải được danh sách gia đình', err);
        setLoadError(isTimeoutError(err) ? 'Máy chủ phản hồi quá chậm'
          : err instanceof Error ? err.message : 'Không tải được danh sách gia đình');
      })
      .finally(() => { timeout.cancel(); setLoading(false); });
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- tải danh sách lúc vào trang
  useEffect(() => { load(); }, [load]);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      <header className="flex items-center gap-3 px-4 sm:px-6 py-4 bg-white dark:bg-gray-900 border-b border-gray-100 dark:border-gray-800">
        <Link to="/" aria-label="Quay lại"
          className="p-2 -ml-2 rounded-xl text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800">
          <ArrowLeft size={20} />
        </Link>
        <Shield size={20} className="text-amber-500" />
        <h1 className="flex-1 text-base font-semibold text-gray-800 dark:text-gray-100">Quản trị máy chủ</h1>
        <ThemeToggle />
      </header>

      <main className="px-4 sm:px-6 py-5 max-w-2xl mx-auto">
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
          Danh sách các gia đình trên máy chủ này. Bạn chỉ thấy tên, số thành viên và ngày tạo; nội dung của
          mỗi gia đình chỉ thành viên gia đình đó xem được.
        </p>

        {loadError ? (
          <div role="alert" className="text-center py-12">
            <p className="text-sm text-gray-600 dark:text-gray-300 mb-3">{loadError}</p>
            <button onClick={load} disabled={loading}
              className="px-4 py-2.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white text-sm font-medium rounded-xl min-h-[44px]">
              {loading ? 'Đang thử lại…' : 'Thử lại'}
            </button>
          </div>
        ) : families === null ? (
          <div className="space-y-3">
            {[1, 2, 3].map(i => <div key={i} className="h-16 bg-gray-100 dark:bg-gray-800 rounded-2xl animate-pulse" />)}
          </div>
        ) : families.length === 0 ? (
          <p className="text-center text-gray-400 dark:text-gray-500 text-sm py-16">Chưa có gia đình nào</p>
        ) : (
          <ul className="space-y-3">
            {families.map(f => (
              <li key={f.id} className="flex items-center gap-3 p-4 bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 rounded-2xl">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-800 dark:text-gray-100 truncate">{f.name}</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500 flex items-center gap-1.5">
                    <Users size={12} /> {f.member_count} thành viên · tạo ngày {formatDate(f.created_at)}
                  </p>
                </div>
                <button onClick={() => setTarget(f)} title="Xoá gia đình" aria-label={`Xoá gia đình ${f.name}`}
                  className="p-2 text-gray-300 dark:text-gray-600 hover:text-red-500 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors min-w-[40px] min-h-[40px] flex items-center justify-center">
                  <Trash2 size={16} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>

      <DeleteFamilyModal family={target} onClose={() => setTarget(null)}
        onDeleted={id => setFamilies(prev => prev?.filter(f => f.id !== id) ?? prev)} />
    </div>
  );
}

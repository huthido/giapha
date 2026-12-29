import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { GitBranch, Home, LogOut, Plus, Shield, Link2, Check } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { OwnPasswordField } from '../components/auth/OwnPasswordField';
import { needsOwnPassword, ownPasswordReady, rememberPasswordMaybeChanged, EMPTY_OWN_PASSWORD } from '../lib/ownPassword';
import { ApiError } from '../lib/api';
import { useToast } from '../components/ui/Toast';

const FAMILY_NAME_MAX = 80; // khớp FAMILY_NAME_MAX của server (lib/families.ts)

/** Đường dẫn /join?token=... trong một link mời dán vào, hoặc null nếu không phải link mời của trang này. */
function invitePathOf(pasted: string): string | null {
  const text = pasted.trim();
  if (!text) return null;
  try {
    const url = new URL(text, window.location.origin);
    const token = url.searchParams.get('token');
    // Chỉ đi tới trang /join của CHÍNH trang web này, không theo link sang nơi khác
    if (url.origin !== window.location.origin || url.pathname !== '/join' || !token) return null;
    return `/join?token=${encodeURIComponent(token)}`;
  } catch {
    return null;
  }
}

/**
 * "Gia đình của tôi": nơi tài khoản chưa có gia đình chọn bước đầu tiên (tạo gia đình mới hoặc mở
 * link mời), và nơi người ở nhiều gia đình chuyển giữa các gia đình.
 */
export function Welcome() {
  const { user, logout, refreshSession, switchFamily, createFamily } = useAuth();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const [name, setName] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const [busy, setBusy] = useState<string | null>(null); // 'create' hoặc id gia đình đang mở
  const [error, setError] = useState('');
  const [inviteError, setInviteError] = useState('');
  // Server đòi đặt mật khẩu mới trước khi tạo gia đình (mật khẩu hiện tại từng do người khác đặt hộ)
  const [ownPasswordNeeded, setOwnPasswordNeeded] = useState(false);
  const [ownPassword, setOwnPassword] = useState(EMPTY_OWN_PASSWORD);

  // Thông tin gia đình trong bộ nhớ có thể đã cũ (vừa nhận lời mời ở trang khác, vừa bị gỡ khỏi
  // một gia đình): hỏi lại một lần khi vào trang. Hỏi không được thì cứ dùng thông tin đang có.
  // Bị đưa tới đây vì "chưa có gia đình" mà hoá ra đã có (vừa nhận lời mời xong): vào thẳng trang
  // chủ bằng cách TẢI LẠI trang, để kết nối realtime (mở từ lúc chưa có gia đình) mở lại theo gia
  // đình vừa vào.
  useEffect(() => {
    const cameWithoutFamily = !user?.family_id;
    let left = false;
    refreshSession()
      .then(fresh => { if (!left && cameWithoutFamily && fresh.family_id) window.location.replace('/'); })
      .catch(err => console.error('[welcome] Chưa làm mới được danh sách gia đình', err));
    return () => { left = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chỉ hỏi một lần lúc vào trang
  }, []);

  const families = user?.families ?? [];

  const open = async (familyId: string) => {
    if (busy) return;
    if (familyId === user?.family_id) { navigate('/'); return; }
    setError('');
    setBusy(familyId);
    try {
      await switchFamily(familyId); // thành công thì trang tự tải lại
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chưa mở được gia đình này, hãy thử lại');
      setBusy(null);
    }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = name.trim();
    if (!cleaned || busy) return;
    setError('');
    setBusy('create');
    const sentPassword = ownPasswordNeeded ? ownPassword : undefined;
    try {
      await createFamily(cleaned, sentPassword); // thành công thì trang tự tải lại
    } catch (err) {
      const reason = err instanceof Error && err.message ? err.message : 'Chưa tạo được gia đình, hãy thử lại';
      // Chỉ khi server TỪ CHỐI (4xx) mới chắc là chưa có gì được ghi
      const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
      if (needsOwnPassword(err)) {
        setOwnPasswordNeeded(true);
        // Lần đầu bị đòi: ô đặt mật khẩu tự giải thích, không báo lỗi. Đã gửi mật khẩu mà vẫn bị
        // đòi (mật khẩu vừa bị đổi ở nơi khác) thì phải nói ra.
        if (sentPassword) setError(reason);
      } else if (sentPassword && !refused) {
        // Mất mạng, quá giờ, 5xx sau khi đã gửi mật khẩu mới: server có thể đã tạo gia đình VÀ
        // đổi mật khẩu, khi đó phiên này hết hiệu lực và lần bấm tiếp theo đưa về trang đăng
        // nhập. Phải nói trước là dùng mật khẩu nào, và để lại cờ cho trang đăng nhập nhắc lại:
        // lỗi trên trang này bị xoá ở lần bấm kế tiếp, còn toast tự tắt sau vài giây.
        console.error('[welcome] Chưa rõ gia đình đã được tạo và mật khẩu đã được đổi hay chưa', err);
        rememberPasswordMaybeChanged(user?.email);
        const unknown = `Chưa rõ gia đình đã được tạo hay chưa (${reason}). Hãy thử lại; nếu bị đưa về trang đăng nhập thì mật khẩu đã được đổi: hãy đăng nhập bằng mật khẩu mới vừa đặt.`;
        setError(unknown);
        showToast(unknown, 'error');
      } else {
        setError(reason);
      }
      setBusy(null);
    }
  };

  const openInvite = (e: FormEvent) => {
    e.preventDefault();
    const path = invitePathOf(inviteLink);
    if (!path) { setInviteError('Đây không phải link mời của trang này. Hãy dán nguyên link bạn nhận được.'); return; }
    navigate(path);
  };

  const inputClass = 'w-full px-4 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 rounded-xl focus:outline-none focus:ring-2 focus:ring-amber-400 dark:focus:ring-amber-500 text-sm min-h-[48px]';
  const sectionTitle = 'text-sm font-semibold text-gray-700 dark:text-gray-200 mb-2 flex items-center gap-2';

  return (
    <div className="min-h-screen bg-gradient-to-br from-amber-50 to-orange-50 dark:from-gray-950 dark:to-gray-900 flex items-center justify-center p-4">
      <div className="absolute top-4 right-4"><ThemeToggle /></div>
      <div className="bg-white dark:bg-gray-900 rounded-3xl shadow-xl w-full max-w-md p-6 sm:p-8 border border-gray-100 dark:border-gray-800">
        <div className="text-center mb-6">
          <div className="w-14 h-14 bg-amber-500 rounded-2xl flex items-center justify-center mx-auto mb-3">
            <GitBranch size={28} className="text-white" />
          </div>
          <h1 className="text-xl font-bold text-gray-800 dark:text-gray-100">Gia đình của tôi</h1>
          <p className="text-gray-500 dark:text-gray-400 text-sm mt-1">
            {families.length === 0
              ? `Chào ${user?.name ?? 'bạn'}! Tài khoản của bạn chưa ở trong gia đình nào.`
              : 'Mỗi gia đình là một không gian riêng: người gia đình này không thấy gì của gia đình khác.'}
          </p>
        </div>

        {error && <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">{error}</p>}

        {families.length > 0 && (
          <section className="mb-6">
            <h2 className={sectionTitle}><Home size={15} /> Mở một gia đình</h2>
            <ul className="space-y-2">
              {families.map(f => {
                const current = f.id === user?.family_id;
                return (
                  <li key={f.id}>
                    <button onClick={() => void open(f.id)} disabled={busy !== null}
                      className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl border text-left transition-colors min-h-[52px] disabled:opacity-60 ${
                        current
                          ? 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40'
                          : 'border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800'
                      }`}>
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm font-medium text-gray-800 dark:text-gray-100 truncate">{f.name}</span>
                        <span className="block text-xs text-gray-400 dark:text-gray-500">
                          {f.role === 'admin' ? 'Bạn là quản trị viên' : 'Bạn là thành viên'}
                        </span>
                      </span>
                      {busy === f.id
                        ? <span className="text-xs text-gray-400">Đang mở…</span>
                        : current && <span className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400"><Check size={14} /> Đang mở</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section className="mb-6">
          <h2 className={sectionTitle}><Plus size={15} /> Tạo gia đình mới</h2>
          <form onSubmit={create} className="space-y-3">
            <div className="flex gap-2">
              <label htmlFor="family-name" className="sr-only">Tên gia đình</label>
              <input id="family-name" value={name} onChange={e => setName(e.target.value)} maxLength={FAMILY_NAME_MAX}
                placeholder="Ví dụ: Gia đình họ Nguyễn" className={inputClass} />
              <button type="submit"
                disabled={!name.trim() || busy !== null || (ownPasswordNeeded && !ownPasswordReady(ownPassword))}
                className="shrink-0 px-4 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white text-sm font-medium rounded-xl min-h-[48px] touch-manipulation">
                {busy === 'create' ? 'Đang tạo…' : 'Tạo'}
              </button>
            </div>
            {ownPasswordNeeded && (
              <OwnPasswordField id="family-own-password" value={ownPassword} onChange={setOwnPassword} disabled={busy !== null} />
            )}
          </form>
          <p className="mt-1.5 text-xs text-gray-400 dark:text-gray-500">Bạn sẽ là quản trị viên của gia đình này và mời người thân vào sau.</p>
        </section>

        <section className="mb-6">
          <h2 className={sectionTitle}><Link2 size={15} /> Có link mời?</h2>
          <form onSubmit={openInvite} className="flex gap-2">
            <label htmlFor="invite-link" className="sr-only">Link mời</label>
            <input id="invite-link" value={inviteLink} onChange={e => { setInviteLink(e.target.value); setInviteError(''); }}
              placeholder="Dán link mời bạn nhận được" className={inputClass} />
            <button type="submit" disabled={!inviteLink.trim()}
              className="shrink-0 px-4 border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 text-sm font-medium rounded-xl min-h-[48px] touch-manipulation">
              Mở
            </button>
          </form>
          {inviteError
            ? <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">{inviteError}</p>
            : <p className="mt-1.5 text-xs text-gray-400 dark:text-gray-500">Mở link mời để vào gia đình của người đã mời bạn.</p>}
        </section>

        <div className="flex items-center justify-between pt-4 border-t border-gray-100 dark:border-gray-800 text-sm">
          {user?.is_server_admin
            ? <Link to="/server-admin" className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"><Shield size={15} /> Quản trị máy chủ</Link>
            : <span />}
          <button onClick={logout} className="flex items-center gap-1.5 text-gray-500 dark:text-gray-400 hover:text-red-500 dark:hover:text-red-400">
            <LogOut size={15} /> Đăng xuất
          </button>
        </div>
      </div>
    </div>
  );
}

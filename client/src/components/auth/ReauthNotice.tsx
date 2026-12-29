import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { PROVIDER_NAME, beginReauth, reauthExpiresAt } from '../../lib/reauth';
import type { OAuthProvider } from '../../lib/reauth';

const formatTime = (ms: number) =>
  new Date(ms).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });

/**
 * Lời nhắc trong các hộp thoại thao tác nhạy cảm, dành cho quản trị viên chỉ đăng nhập bằng
 * Google/Facebook: không có mật khẩu để hỏi nên phải xác thực lại với nhà cung cấp. Bấm nút sẽ
 * rời trang; xong thì người dùng quay về trang Quản trị và mở lại hộp thoại.
 */
export function ReauthNotice() {
  const { user, token } = useAuth();
  const [now, setNow] = useState(() => Date.now());
  const [starting, setStarting] = useState<OAuthProvider | null>(null);
  const [error, setError] = useState('');

  // Cho lời nhắc tự đổi khi 10 phút trôi qua lúc hộp thoại đang mở
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const expiresAt = reauthExpiresAt(token);
  const providers = user?.oauth_providers ?? [];
  const fresh = expiresAt !== null && expiresAt > now;

  const start = async (provider: OAuthProvider) => {
    if (starting) return;
    setError('');
    setStarting(provider);
    try {
      await beginReauth(provider); // thành công thì trình duyệt rời trang, không quay lại đây
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chưa bắt đầu xác thực lại được, hãy thử lại');
      setStarting(null);
    }
  };

  // Còn hiệu lực (theo đồng hồ máy này): vẫn để lại lối xác thực lại. Đồng hồ máy người dùng lệch
  // với máy chủ thì máy chủ có thể đã coi là hết hạn và đòi "Xác thực lại"; ẩn nút đi là hết đường.
  if (fresh) {
    return (
      <div className="space-y-1">
        <p className="flex items-start gap-2 text-xs text-green-700 dark:text-green-400">
          <ShieldCheck size={15} className="shrink-0 mt-px" />
          <span>Bạn đã xác thực lại. Thao tác này làm được đến {formatTime(expiresAt)}.</span>
        </p>
        <p className={providers.length ? 'text-xs text-gray-500 dark:text-gray-400' : 'hidden'}>
          Nếu vẫn bị từ chối:{' '}
          {providers.map((provider, i) => (
            <span key={provider}>
              {i > 0 && ' · '}
              <button type="button" onClick={() => void start(provider)} disabled={starting !== null}
                className="underline hover:text-gray-700 dark:hover:text-gray-200 disabled:opacity-50">
                {starting === provider ? 'đang chuyển trang...' : `xác thực lại với ${PROVIDER_NAME[provider]}`}
              </button>
            </span>
          ))}
        </p>
        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-gray-500 dark:text-gray-400">
        Tài khoản của bạn đăng nhập bằng Google/Facebook nên không có mật khẩu để xác nhận.
        Hãy xác thực lại trước; sau đó bạn có 10 phút để mở lại hộp thoại này và thực hiện thao tác.
      </p>
      {providers.map(provider => (
        <button key={provider} type="button" onClick={() => void start(provider)} disabled={starting !== null}
          className="w-full flex items-center justify-center gap-2 py-3 px-4 border border-gray-200 dark:border-gray-700 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors min-h-[48px] touch-manipulation">
          <ShieldCheck size={15} />
          {starting === provider ? 'Đang chuyển trang...' : `Xác thực lại với ${PROVIDER_NAME[provider]}`}
        </button>
      ))}
      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>
      )}
    </div>
  );
}

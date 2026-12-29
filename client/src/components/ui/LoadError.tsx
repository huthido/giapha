import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';

interface LoadErrorProps {
  message: string;
  /** Trả về Promise thì nút tự khoá và ghi "Đang thử lại…" cho tới khi Promise xong. */
  onRetry?: () => void | Promise<unknown>;
  /** Cho nơi gọi không có Promise để trả về (tải lại qua effect) tự báo là đang thử lại. */
  retrying?: boolean;
  /** Bản gọn cho hộp thoại và cột hẹp */
  compact?: boolean;
}

/**
 * Hiện THAY cho trạng thái rỗng ("Chưa có …") khi tải dữ liệu hỏng. Toast tự tắt sau vài giây,
 * còn lại màn hình trống thì người dùng sẽ tin là không có dữ liệu; lỗi phải nằm lại tại chỗ.
 */
export function LoadError({ message, onRetry, retrying = false, compact = false }: LoadErrorProps) {
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Thử lại mà hỏng tiếp với đúng thông báo cũ thì màn hình không đổi gì: phải cho thấy nút có chạy
  const busy = retrying || pending;
  const handleRetry = async () => {
    if (!onRetry || busy) return;
    setPending(true);
    try {
      await onRetry();
    } finally {
      // Thử lại thành công thì khối này thường đã bị gỡ khỏi màn hình
      if (mounted.current) setPending(false);
    }
  };

  return (
    <div role="alert" className={`text-center px-4 ${compact ? 'py-6' : 'py-16'}`}>
      <p className="text-sm text-red-600 dark:text-red-400">{message}</p>
      {onRetry && (
        <button type="button" onClick={handleRetry} disabled={busy}
          className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-60">
          <RefreshCw size={14} className={busy ? 'animate-spin' : ''} /> {busy ? 'Đang thử lại…' : 'Thử lại'}
        </button>
      )}
    </div>
  );
}

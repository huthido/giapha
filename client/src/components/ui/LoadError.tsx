import { RefreshCw } from 'lucide-react';

interface LoadErrorProps {
  message: string;
  onRetry?: () => void;
  /** Bản gọn cho hộp thoại và cột hẹp */
  compact?: boolean;
}

/**
 * Hiện THAY cho trạng thái rỗng ("Chưa có …") khi tải dữ liệu hỏng. Toast tự tắt sau vài giây,
 * còn lại màn hình trống thì người dùng sẽ tin là không có dữ liệu; lỗi phải nằm lại tại chỗ.
 */
export function LoadError({ message, onRetry, compact = false }: LoadErrorProps) {
  return (
    <div role="alert" className={`text-center px-4 ${compact ? 'py-6' : 'py-16'}`}>
      <p className="text-sm text-red-600 dark:text-red-400">{message}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}
          className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
          <RefreshCw size={14} /> Thử lại
        </button>
      )}
    </div>
  );
}

import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { OWN_PASSWORD_MIN_LENGTH } from '../../lib/ownPassword';
import type { OwnPasswordInput } from '../../lib/ownPassword';

interface Props {
  /** Tiền tố id của hai ô (để nhãn trỏ đúng ô khi trang có nhiều biểu mẫu). */
  id: string;
  value: OwnPasswordInput;
  onChange: (value: OwnPasswordInput) => void;
  disabled?: boolean;
}

/**
 * Hai ô (mật khẩu hiện tại, mật khẩu mới) khi server đòi đặt mật khẩu mới trước khi vào / tạo một
 * gia đình (mã `own_password_required`, xem lib/ownPassword): giải thích vì sao phải đặt, và
 * chuyện gì xảy ra với mật khẩu cũ cùng các thiết bị đang đăng nhập.
 */
export function OwnPasswordField({ id, value, onChange, disabled }: Props) {
  const [show, setShow] = useState(false);
  const type = show ? 'text' : 'password';
  const inputClass = 'w-full px-4 py-3 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 rounded-xl focus:outline-none focus:ring-2 focus:ring-amber-400 dark:focus:ring-amber-500 text-sm min-h-[48px]';
  const labelClass = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5';
  return (
    <div className="text-left space-y-3">
      <div role="status" className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-800 dark:text-amber-200">
        Mật khẩu của tài khoản này từng do người khác đặt hộ (quản trị viên hoặc người tạo hồ sơ), nên có
        thể họ vẫn biết mật khẩu. Vì vậy mỗi lần vào hoặc tạo một gia đình, bạn cần đặt mật khẩu mới chỉ
        mình bạn biết. Mật khẩu cũ sẽ không dùng được nữa và mọi thiết bị khác đang đăng nhập tài khoản
        này sẽ bị đăng xuất. Nếu bạn không biết mật khẩu hiện tại: một quản trị viên KHÁC của gia đình bạn
        đang ở đặt lại được cho bạn, với điều kiện tài khoản của bạn ở đúng một gia đình và không phải
        quản trị máy chủ. Các trường hợp còn lại chưa có ai đặt lại hộ được, hãy liên hệ người quản lý máy chủ.
      </div>
      <div>
        <label htmlFor={`${id}-current`} className={labelClass}>Mật khẩu hiện tại</label>
        <div className="relative">
          <input id={`${id}-current`} type={type} value={value.current}
            onChange={e => onChange({ ...value, current: e.target.value })}
            autoComplete="current-password" required disabled={disabled} className={`${inputClass} pr-12`} />
          <button type="button" onClick={() => setShow(s => !s)}
            aria-label={show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
            className="absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 p-2 rounded-lg min-w-[40px] min-h-[40px] flex items-center justify-center">
            {show ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
      </div>
      <div>
        <label htmlFor={`${id}-new`} className={labelClass}>Mật khẩu mới (≥ {OWN_PASSWORD_MIN_LENGTH} ký tự)</label>
        <input id={`${id}-new`} type={type} value={value.next}
          onChange={e => onChange({ ...value, next: e.target.value })}
          autoComplete="new-password" required minLength={OWN_PASSWORD_MIN_LENGTH} disabled={disabled} className={inputClass} />
      </div>
    </div>
  );
}

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { BottomNav } from './BottomNav';
import { useCall } from '../../contexts/CallContext';
import { IncomingCallModal } from '../video-call/IncomingCallModal';
import { CallWindow } from '../video-call/CallWindow';
import { useAuth } from '../../contexts/AuthContext';
import { ChangePasswordModal } from '../auth/ChangePasswordModal';

interface AppLayoutProps {
  children: ReactNode;
  title?: string;
}

export function AppLayout({ children, title }: AppLayoutProps) {
  const { incomingCall, activeCall } = useCall();
  const [navOpen, setNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const { user } = useAuth();

  return (
    <div className="flex h-[100dvh] bg-gray-50 dark:bg-gray-950">
      {/* Desktop spacer — matches sidebar width, collapses when sidebar is hidden */}
      <div className={`hidden md:block flex-shrink-0 transition-all duration-200 ${sidebarCollapsed ? 'w-0' : 'w-64'}`} aria-hidden="true" />
      <Sidebar open={navOpen} onClose={() => setNavOpen(false)} collapsed={sidebarCollapsed}
        onChangePassword={() => setChangingPassword(true)} />
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <TopBar title={title} onToggleSidebar={() => setSidebarCollapsed(c => !c)} sidebarCollapsed={sidebarCollapsed} />
        {/* Mật khẩu do người tạo hồ sơ hoặc quản trị viên đặt hộ: nhắc cho tới khi chủ tài khoản tự đổi */}
        {!!user?.must_change_password && (
          <div className="flex items-center gap-3 px-4 py-2.5 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-100 dark:border-amber-900/50 text-sm text-amber-800 dark:text-amber-200">
            <p className="flex-1 min-w-0">
              Mật khẩu của bạn do người khác đặt (người tạo hồ sơ hoặc quản trị viên), nên họ vẫn đăng nhập được vào tài khoản này. Hãy đổi mật khẩu.
            </p>
            <button onClick={() => setChangingPassword(true)}
              className="shrink-0 px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-white rounded-lg text-sm font-medium transition-colors whitespace-nowrap">
              Đổi mật khẩu
            </button>
          </div>
        )}
        <main className="flex-1 overflow-y-auto">
          {children}
        </main>
        <BottomNav onMenu={() => setNavOpen(true)} />
      </div>
      {incomingCall && <IncomingCallModal />}
      {activeCall && <CallWindow />}
      <ChangePasswordModal open={changingPassword} onClose={() => setChangingPassword(false)} />
    </div>
  );
}

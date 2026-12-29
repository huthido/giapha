import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { SocketProvider } from './contexts/SocketContext';
import { CallProvider } from './contexts/CallContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { ToastProvider } from './components/ui/Toast';
import { Login } from './pages/Login';
import { Register } from './pages/Register';
import { Feed } from './pages/Feed';
import { FamilyTree } from './pages/FamilyTree';
import { Chat } from './pages/Chat';
import { Profile } from './pages/Profile';
import { Albums } from './pages/Albums';
import { Events } from './pages/Events';
import { Admin } from './pages/Admin';
import { AuthCallback } from './pages/AuthCallback';
import { Join } from './pages/Join';
import { SharedTree } from './pages/SharedTree';
import { Welcome } from './pages/Welcome';
import { ServerAdmin } from './pages/ServerAdmin';

/**
 * Màn chờ trong lúc hỏi server xem token thuộc về ai. Hỏi không được (mất mạng, máy chủ lỗi) thì
 * nói rõ lý do và cho người dùng lối ra, thay vì quay mãi hoặc để trang trắng.
 */
function SessionLoading() {
  const { loadError, retrySession, retrying, logout } = useAuth();
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-950 p-6">
      {loadError ? (
        <div role="alert" className="text-center max-w-sm">
          <p className="text-gray-800 dark:text-gray-100 font-medium mb-1">Chưa tải được thông tin đăng nhập</p>
          <p className="text-gray-500 dark:text-gray-400 text-sm mb-5">{loadError}. Ứng dụng đang tự thử lại.</p>
          <div className="flex justify-center gap-2">
            <button onClick={retrySession} disabled={retrying}
              className="px-4 py-2.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white text-sm font-medium rounded-xl min-h-[44px] touch-manipulation">
              {retrying ? 'Đang thử lại…' : 'Thử lại'}
            </button>
            <button onClick={logout}
              className="px-4 py-2.5 border border-gray-200 dark:border-gray-700 text-gray-700 dark:text-gray-200 text-sm font-medium rounded-xl min-h-[44px] touch-manipulation hover:bg-gray-100 dark:hover:bg-gray-800">
              Đăng xuất
            </button>
          </div>
        </div>
      ) : (
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-amber-400 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-gray-400 text-sm">Đang tải...</p>
        </div>
      )}
    </div>
  );
}

/** Chỉ cần đăng nhập, không cần đang mở gia đình nào (trang "Gia đình của tôi"). */
function PrivateRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <SessionLoading />;
  return user ? <>{children}</> : <Navigate to="/login" replace />;
}

/**
 * Mọi trang hiển thị dữ liệu của một gia đình. Tài khoản chưa ở gia đình nào (vừa đăng ký, vừa bị
 * gỡ, gia đình vừa bị xoá) được đưa tới trang "Gia đình của tôi" để tạo gia đình hoặc mở link mời.
 */
function FamilyRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <SessionLoading />;
  if (!user) return <Navigate to="/login" replace />;
  return user.family_id ? <>{children}</> : <Navigate to="/welcome" replace />;
}

function PublicRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <SessionLoading />;
  return user ? <Navigate to="/" replace /> : <>{children}</>;
}

function AdminRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <SessionLoading />;
  if (!user) return <Navigate to="/login" replace />;
  if (!user.family_id) return <Navigate to="/welcome" replace />;
  return user.role === 'admin' ? <>{children}</> : <Navigate to="/" replace />;
}

function ServerAdminRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <SessionLoading />;
  if (!user) return <Navigate to="/login" replace />;
  return user.is_server_admin ? <>{children}</> : <Navigate to="/" replace />;
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<PublicRoute><Login /></PublicRoute>} />
      <Route path="/register" element={<PublicRoute><Register /></PublicRoute>} />
      <Route path="/" element={<FamilyRoute><Feed /></FamilyRoute>} />
      <Route path="/tree" element={<FamilyRoute><FamilyTree /></FamilyRoute>} />
      <Route path="/chat" element={<FamilyRoute><Chat /></FamilyRoute>} />
      <Route path="/profile/:userId" element={<FamilyRoute><Profile /></FamilyRoute>} />
      <Route path="/albums" element={<FamilyRoute><Albums /></FamilyRoute>} />
      <Route path="/events" element={<FamilyRoute><Events /></FamilyRoute>} />
      <Route path="/admin" element={<AdminRoute><Admin /></AdminRoute>} />
      <Route path="/welcome" element={<PrivateRoute><Welcome /></PrivateRoute>} />
      <Route path="/server-admin" element={<ServerAdminRoute><ServerAdmin /></ServerAdminRoute>} />
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route path="/join" element={<Join />} />
      <Route path="/share/:token" element={<SharedTree />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ThemeProvider>
        <ToastProvider>
          <AuthProvider>
            <SocketProvider>
              <CallProvider>
                <AppRoutes />
              </CallProvider>
            </SocketProvider>
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </BrowserRouter>
  );
}

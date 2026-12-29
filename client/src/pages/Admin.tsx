import { useState, useEffect } from 'react';
import type { FormEvent } from 'react';
import { Shield, ShieldOff, Search, Trash2, ChevronDown, ChevronUp, Baby, KeyRound, UserMinus, Pencil } from 'lucide-react';
import { AppLayout } from '../components/layout/AppLayout';
import { Avatar } from '../components/ui/Avatar';
import { api } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/ui/Toast';
import { formatDate } from '../lib/utils';
import { ResetPasswordModal } from '../components/auth/ResetPasswordModal';
import { GrantAdminModal } from '../components/auth/GrantAdminModal';
import { DeleteMemberModal } from '../components/auth/DeleteMemberModal';
import { RemoveMemberModal } from '../components/auth/RemoveMemberModal';

const FAMILY_NAME_MAX = 80; // khớp FAMILY_NAME_MAX của server (lib/families.ts)

interface Member {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  bio: string | null;
  date_of_birth: string | null;
  phone: string | null;
  address: string | null;
  role: 'admin' | 'member';
  created_at: string;
  managed_by: string | null;
  gender: string | null;
  hometown: string | null;
  occupation: string | null;
  /** 1 khi tài khoản đăng nhập bằng mật khẩu (không phải hồ sơ được quản lý hay chỉ có Google/Facebook). */
  has_password?: number;
  /** 0 khi hồ sơ chưa có đăng nhập riêng (người tạo còn thay mặt). */
  has_login?: number;
  /**
   * 0 khi tài khoản còn ở gia đình khác: quản trị viên của gia đình này không đặt lại mật khẩu,
   * không xoá hẳn tài khoản đó được (việc đó chạm tới gia đình kia), chỉ gỡ khỏi gia đình này.
   */
  only_this_family?: number;
}

function MemberRow({ member, isSelf, adminCount, onRevokeAdmin, onGrantAdmin, onDelete, onRemove, onResetPassword }: {
  member: Member;
  isSelf: boolean;
  adminCount: number;
  onRevokeAdmin: (id: string) => void;
  onGrantAdmin: (member: Member) => void;
  onDelete: (member: Member) => void;
  onRemove: (member: Member) => void;
  onResetPassword: (member: Member) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isLastAdmin = member.role === 'admin' && adminCount <= 1;
  const inOtherFamily = member.only_this_family === 0;
  // Hồ sơ chưa có đăng nhập chỉ tồn tại trên cây của gia đình này: không "gỡ" được, chỉ xoá
  const hasLogin = member.has_login !== 0;

  return (
    <div className="bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 rounded-2xl overflow-hidden">
      <div className="flex items-center gap-3 p-4">
        <Avatar src={member.avatar} name={member.name} size="md" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium text-gray-800 dark:text-gray-100 truncate">
              {member.name}
              {isSelf && <span className="text-gray-400 font-normal ml-1">(bạn)</span>}
              {member.managed_by && member.has_login === 0 && <span className="ml-1"><Baby size={12} className="inline text-blue-400" /></span>}
            </p>
            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium flex-shrink-0 ${
              member.role === 'admin'
                ? 'bg-amber-100 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400'
                : 'bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400'
            }`}>
              {member.role === 'admin' && <Shield size={10} />}
              {member.role === 'admin' ? 'Admin' : 'Thành viên'}
            </span>
          </div>
          <p className="text-xs text-gray-400 dark:text-gray-500 truncate">{member.email}</p>
        </div>

        <div className="flex items-center gap-1.5 flex-shrink-0">
          <button onClick={() => setExpanded(e => !e)}
            className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors">
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>

          {member.role === 'admin' ? (
            <button onClick={() => onRevokeAdmin(member.id)}
              disabled={isSelf || isLastAdmin}
              title={isSelf ? 'Không thể đổi vai trò của chính mình' : isLastAdmin ? 'Phải có ít nhất 1 admin' : ''}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-sm text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
              <ShieldOff size={13} /> Thu hồi
            </button>
          ) : (
            <button onClick={() => onGrantAdmin(member)}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-sm text-white bg-amber-500 hover:bg-amber-600 transition-colors">
              <Shield size={13} /> Cấp quyền
            </button>
          )}

          {!isSelf && !!member.has_password && !inOtherFamily && (
            <button onClick={() => onResetPassword(member)}
              title="Đặt lại mật khẩu" aria-label={`Đặt lại mật khẩu cho ${member.name}`}
              className="p-1.5 text-gray-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40 rounded-lg transition-colors">
              <KeyRound size={14} />
            </button>
          )}

          {!isSelf && hasLogin && (
            <button onClick={() => onRemove(member)} disabled={isLastAdmin}
              title={isLastAdmin ? 'Phải có ít nhất 1 admin' : 'Gỡ khỏi gia đình'} aria-label={`Gỡ ${member.name} khỏi gia đình`}
              className="p-1.5 text-gray-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
              <UserMinus size={14} />
            </button>
          )}

          {!isSelf && !inOtherFamily && (
            <button onClick={() => onDelete(member)} title="Xoá tài khoản" aria-label={`Xoá tài khoản ${member.name}`}
              className="p-1.5 text-gray-300 dark:text-gray-600 hover:text-red-500 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors">
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="border-t border-gray-100 dark:border-gray-800 px-4 pb-4 pt-3 grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-2 text-xs text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-900/50">
          {member.phone      && <span>📞 {member.phone}</span>}
          {member.date_of_birth && <span>🎂 {formatDate(member.date_of_birth)}</span>}
          {member.gender     && <span>⚧ {member.gender}</span>}
          {member.hometown   && <span>🏠 {member.hometown}</span>}
          {member.occupation && <span>💼 {member.occupation}</span>}
          {member.address    && <span>📍 {member.address}</span>}
          <span className="text-gray-400 dark:text-gray-600">Tham gia: {formatDate(member.created_at)}</span>
          {member.managed_by && member.has_login === 0 && <span className="text-blue-400">Tài khoản được quản lý</span>}
          {inOtherFamily && (
            <span className="col-span-full text-gray-400 dark:text-gray-500">
              Tài khoản này còn ở gia đình khác: bạn chỉ gỡ được khỏi gia đình này, không đặt lại mật khẩu hay xoá tài khoản được.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Đổi tên gia đình đang mở (chỉ quản trị viên của gia đình thấy trang này). */
function FamilyNameForm() {
  const { user, updateUser } = useAuth();
  const { showToast } = useToast();
  const [name, setName] = useState(user?.family_name ?? '');
  const [saving, setSaving] = useState(false);
  const unchanged = name.trim() === (user?.family_name ?? '');

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!user || saving || unchanged || !name.trim()) return;
    setSaving(true);
    try {
      const saved = await api.put<{ id: string; name: string }>('/families/current', { name: name.trim() });
      updateUser({
        ...user,
        family_name: saved.name,
        families: user.families?.map(f => (f.id === saved.id ? { ...f, name: saved.name } : f)),
      });
      setName(saved.name);
      showToast('Đã đổi tên gia đình', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Không đổi được tên gia đình', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="mb-5 p-4 bg-white dark:bg-gray-900 border border-gray-100 dark:border-gray-800 rounded-2xl">
      <label htmlFor="family-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Tên gia đình</label>
      <div className="flex gap-2">
        <input id="family-name" value={name} onChange={e => setName(e.target.value)} maxLength={FAMILY_NAME_MAX} required
          className="flex-1 min-w-0 px-3 py-2 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-400" />
        <button type="submit" disabled={saving || unchanged || !name.trim()}
          className="shrink-0 flex items-center gap-1.5 px-3 py-2 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white text-sm font-medium rounded-xl">
          <Pencil size={13} /> {saving ? 'Đang lưu…' : 'Đổi tên'}
        </button>
      </div>
    </form>
  );
}

export function Admin() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'admin' | 'member'>('all');
  const [resetTarget, setResetTarget] = useState<Member | null>(null);
  const [grantTarget, setGrantTarget] = useState<Member | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Member | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);

  useEffect(() => {
    api.get<Member[]>('/users')
      .then(setMembers)
      .catch((e: Error) => showToast(e.message, 'error'))
      .finally(() => setLoading(false));
  }, [showToast]);

  const adminCount = members.filter(m => m.role === 'admin').length;

  const setRole = (id: string, role: 'admin' | 'member') =>
    setMembers(prev => prev.map(m => m.id === id ? { ...m, role } : m));

  // Cấp quyền admin và xoá tài khoản đi qua hộp thoại riêng (phải nhập lại mật khẩu); thu hồi
  // quyền thì làm ngay.
  const revokeAdmin = async (id: string) => {
    try {
      await api.put(`/users/${id}/role`, { role: 'member' });
      setRole(id, 'member');
      showToast('Đã thu hồi quyền admin', 'success');
    } catch (e) { showToast((e as Error).message, 'error'); }
  };

  const filtered = members
    .filter(m => !query || m.name.toLowerCase().includes(query.toLowerCase()) || m.email?.toLowerCase().includes(query.toLowerCase()))
    .filter(m => filter === 'all' || m.role === filter);

  return (
    <AppLayout title="Quản lý thành viên">
      <div className="px-4 sm:px-6 py-5 sm:py-6 max-w-3xl mx-auto">
        <FamilyNameForm />

        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <div className="flex gap-1 border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
            {(['all', 'admin', 'member'] as const).map(f => (
              <button key={f} onClick={() => setFilter(f)}
                className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                  filter === f ? 'bg-amber-500 text-white' : 'text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800'
                }`}>
                {f === 'all' ? `Tất cả (${members.length})` : f === 'admin' ? `Admin (${adminCount})` : `Thành viên (${members.length - adminCount})`}
              </button>
            ))}
          </div>

          <div className="relative flex-1 min-w-[180px]">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input value={query} onChange={e => setQuery(e.target.value)}
              placeholder="Tìm theo tên hoặc email..."
              className="w-full pl-8 pr-3 py-2 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-400" />
          </div>
        </div>

        {loading ? (
          <div className="space-y-3">
            {[1,2,3,4,5].map(i => <div key={i} className="h-16 bg-gray-100 dark:bg-gray-800 rounded-2xl animate-pulse" />)}
          </div>
        ) : filtered.length === 0 ? (
          <p className="text-center text-gray-400 dark:text-gray-500 text-sm py-16">Không tìm thấy thành viên</p>
        ) : (
          <div className="space-y-3">
            {filtered.map(m => (
              <MemberRow key={m.id} member={m} isSelf={m.id === user?.id} adminCount={adminCount}
                onRevokeAdmin={revokeAdmin} onGrantAdmin={setGrantTarget}
                onDelete={setDeleteTarget} onRemove={setRemoveTarget} onResetPassword={setResetTarget} />
            ))}
          </div>
        )}
      </div>
      <ResetPasswordModal member={resetTarget} onClose={() => setResetTarget(null)} />
      <GrantAdminModal member={grantTarget} onClose={() => setGrantTarget(null)}
        onGranted={id => setRole(id, 'admin')} />
      <DeleteMemberModal member={deleteTarget} onClose={() => setDeleteTarget(null)}
        onDeleted={id => setMembers(prev => prev.filter(m => m.id !== id))} />
      <RemoveMemberModal member={removeTarget} familyName={user?.family_name ?? ''} onClose={() => setRemoveTarget(null)}
        onRemoved={id => setMembers(prev => prev.filter(m => m.id !== id))} />
    </AppLayout>
  );
}

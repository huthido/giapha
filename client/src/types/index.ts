/** Một gia đình mà người đang đăng nhập là thành viên, kèm vai trò của họ ở đó. */
export interface FamilySummary {
  id: string;
  name: string;
  role: 'admin' | 'member';
}

export interface User {
  id: string;
  name: string;
  email?: string;
  /** Vai trò trong GIA ĐÌNH ĐANG MỞ (quyền admin tính theo từng gia đình); null khi chưa mở gia đình nào. */
  role?: 'admin' | 'member' | null;
  /** Các trường gia đình chỉ có ở người đang đăng nhập (/auth/me, đăng nhập, đăng ký). */
  /** Gia đình đang mở của phiên này; null khi tài khoản chưa ở gia đình nào. */
  family_id?: string | null;
  family_name?: string | null;
  /** Mọi gia đình người này đang là thành viên. */
  families?: FamilySummary[];
  /** 1 khi là quản trị máy chủ (xem danh sách gia đình, xoá gia đình; không xem được nội dung). */
  is_server_admin?: number;
  avatar: string | null;
  cover_photo: string | null;
  bio: string | null;
  date_of_birth: string | null;
  death_date: string | null;
  phone: string | null;
  address: string | null;
  gender: string | null;
  hometown: string | null;
  occupation: string | null;
  created_at: string;
  relation?: string | null;
  managed_by?: string | null;
  /** Chỉ có ở người dùng đang đăng nhập (/auth/me, đăng nhập): 1 khi tài khoản có mật khẩu để đổi. */
  has_password?: number;
  /** 1 khi mật khẩu do người tạo hồ sơ hoặc quản trị viên đặt hộ và chủ tài khoản chưa tự đổi. */
  must_change_password?: number;
  /** 0 khi hồ sơ chưa có đăng nhập riêng (người tạo còn thay mặt). Có ở GET /users/:id và danh sách của admin. */
  has_login?: number;
  /** Chỉ có ở /auth/me: nhà cung cấp đã nối với tài khoản, để hiện nút "Xác thực lại với …". */
  oauth_providers?: ('google' | 'facebook')[];
}

export interface FamilyNode {
  id: string;
  user_id: string;
  parent_node_id: string | null;
  spouse_node_id: string | null;
  generation: number;
  pos_x: number;
  pos_y: number;
  name: string;
  avatar: string | null;
  bio: string | null;
  date_of_birth: string | null;
  managed_by: string | null;
  /** 0 khi hồ sơ chưa có đăng nhập riêng (người tạo còn được sửa hộ). Chỉ có ở cây riêng (/family/tree). */
  has_login?: number;
  /** Chỉ có ở cây chia sẻ công khai (GET /shares/view/:token); cây riêng (/family/tree) không trả về. */
  hometown?: string | null;
}

export interface Relationship {
  id: string;
  user_id: string;
  related_user_id: string;
  relation_type: string;
  user_name: string;
  related_name: string;
  from_node_id: string;
  to_node_id: string;
}

export interface Post {
  id: string;
  author_id: string;
  author_name: string;
  author_avatar: string | null;
  content: string | null;
  media: string;
  reaction_count: number;
  comment_count: number;
  my_reaction: string | null;
  created_at: string;
}

export interface Comment {
  id: string;
  post_id: string;
  author_id: string;
  author_name: string;
  author_avatar: string | null;
  content: string;
  created_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  sender_id: string;
  sender_name: string;
  sender_avatar: string | null;
  content: string | null;
  media: string;
  type: 'text' | 'image' | 'video' | 'file' | 'call';
  read_by: string;
  created_at: string;
  /** Mã do máy người gửi tự sinh; chỉ có trên tin vừa gửi qua socket, không lưu trong DB */
  client_id?: string;
}

export interface Conversation {
  id: string;
  name: string | null;
  type: 'direct' | 'group';
  avatar: string | null;
  created_by: string;
  created_at: string;
  last_message: string | null;
  last_message_at: string | null;
  last_sender_id: string | null;
  unread_count: number;
  /** in_family = 0: người này đã rời / bị gỡ khỏi gia đình, không còn đọc tin hay nhận cuộc gọi được. */
  members: (Pick<User, 'id' | 'name' | 'avatar'> & { in_family?: number })[];
}

export interface Album {
  id: string;
  title: string;
  description: string | null;
  cover_url: string | null;
  /** Ảnh mới nhất của album, chỉ GET /albums trả; dùng làm bìa khi chưa đặt cover_url */
  latest_photo?: string | null;
  owner_id: string;
  owner_name: string;
  owner_avatar: string | null;
  type: 'family' | 'personal';
  photo_count: number;
  created_at: string;
}

export interface Photo {
  id: string;
  album_id: string;
  uploader_id: string;
  uploader_name: string;
  uploader_avatar: string | null;
  url: string;
  caption: string | null;
  created_at: string;
}

export interface Notification {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  data: string;
  read: number;
  created_at: string;
}

export interface Branch {
  id: string;
  name: string;
  description: string | null;
  root_user_id: string;
  root_name: string;
  root_avatar: string | null;
  created_by: string;
  created_at: string;
}

export interface FamilyEvent {
  id: string;
  title: string;
  date: string;
  end_date: string | null;
  description: string | null;
  type: 'family' | 'personal';
  user_id: string | null;
  user_name: string | null;
  user_avatar: string | null;
  creator_name: string;
  created_by: string;
  created_at: string;
}

export interface IncomingCall {
  from: string;
  caller: Pick<User, 'id' | 'name' | 'avatar'>;
  convId: string;
  type: 'audio' | 'video';
}

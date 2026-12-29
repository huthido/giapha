import express, { NextFunction, Request, Response } from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import path from 'path';
import multer from 'multer';
import session from 'express-session';

import { PORT, CLIENT_ORIGIN, SESSION_SECRET, TRUST_PROXY } from './config';
import { userIdFromToken } from './middleware/auth';
import { UPLOAD_DIR } from './middleware/upload';
import authRoutes, { setAuthIO } from './routes/auth';
import oauthRoutes, { passport } from './routes/oauth';
import userRoutes from './routes/users';
import familyRoutes, { setFamilyIO } from './routes/family';
import postRoutes from './routes/posts';
import conversationRoutes from './routes/conversations';
import albumRoutes from './routes/albums';
import notificationRoutes from './routes/notifications';
import uploadRoutes from './routes/upload';
import eventRoutes from './routes/events';
import branchRoutes from './routes/branches';
import inviteRoutes from './routes/invites';
import shareRoutes from './routes/shares';

import { registerChatHandlers } from './socket/chatHandler';
import { registerCallHandlers } from './socket/callHandler';
import { onlineUsers } from './socket/presence';
import { runStartupChecks } from './lib/startup';
import { startBackupSchedule } from './lib/backup';
import { UserInputError, onSafe } from './lib/safe';

// Một promise bị reject mà không ai bắt không được phép làm sập cả server
// (mặc định của Node là thoát tiến trình): ghi log rồi chạy tiếp.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

const app = express();
// Đứng sau reverse proxy (nginx, Traefik): cần biết số lớp proxy để req.ip là
// IP thật của người dùng, nếu không rate limit gộp mọi người vào một IP.
if (TRUST_PROXY !== false) app.set('trust proxy', TRUST_PROXY);
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: CLIENT_ORIGIN, credentials: true },
  maxHttpBufferSize: 10e6,
});

app.use(cors({ origin: CLIENT_ORIGIN, credentials: true }));
app.use(express.json({ limit: '2mb' }));

// Serve ảnh — yêu cầu JWT (qua header Authorization hoặc query ?t=TOKEN)
app.get('/uploads/:filename', (req, res) => {
  const queryToken = typeof req.query.t === 'string' ? req.query.t : undefined;
  const rawToken = queryToken || req.headers.authorization?.split(' ')[1];
  if (!rawToken) { res.status(401).send('Unauthorized'); return; }
  if (!userIdFromToken(rawToken)) { res.status(401).send('Invalid token'); return; }
  const filename = path.basename(req.params.filename as string); // chặn path traversal
  res.sendFile(path.join(UPLOAD_DIR, filename), {
    headers: { 'Cache-Control': 'private, max-age=3600' },
  }, (err) => {
    // File không tồn tại → 404 gọn, không để lộ đường dẫn nội bộ qua error handler
    if (!err) return;
    const { code, status } = err as NodeJS.ErrnoException & { status?: number };
    // Người xem đóng kết nối giữa chừng: không phải lỗi của server
    if (code === 'ECONNABORTED' || res.headersSent) return;
    if (code === 'ENOENT' || status === 404) { res.status(404).send('Not found'); return; }
    // Lỗi khác (sai quyền thư mục, đĩa hỏng…) phải hiện trong log, không giả làm "không tìm thấy"
    console.error(`[uploads] không đọc được file ${filename}:`, err);
    res.status(500).send('Không đọc được file');
  });
});

// Session — chỉ dùng cho OAuth state (short-lived, in-memory)
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 10 * 60 * 1000, secure: false }, // 10 phút
}));
app.use(passport.initialize());
app.use(passport.session());

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.use('/api/auth', authRoutes);
app.use('/api/auth', oauthRoutes);
app.use('/api/users', userRoutes);
app.use('/api/family', familyRoutes);
setFamilyIO(io);
setAuthIO(io);
app.use('/api/posts', postRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/albums', albumRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/invites', inviteRoutes);
app.use('/api/shares', shareRoutes);

// Centralized error handler — turns multer / thrown route errors into clean JSON
// instead of the default HTML 500 (which the JSON-only client can't parse).
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(err); return; }
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: `Lỗi tải file: ${err.message}` });
    return;
  }
  if (err instanceof UserInputError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  // Lỗi 4xx do body-parser sinh ra (JSON hỏng, body quá lớn)
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({
      error: status === 413 ? 'Dữ liệu gửi lên quá lớn' : 'Dữ liệu gửi lên không hợp lệ',
    });
    return;
  }
  // Còn lại là lỗi phía server: ghi log đầy đủ, không trả chi tiết nội bộ cho client.
  // Dùng req.path (không kèm query) để token `?t=` không lọt vào log.
  console.error(`[error] ${req.method} ${req.path}`, err);
  res.status(500).json({ error: 'Lỗi máy chủ' });
});

io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) { next(new Error('Authentication error')); return; }
  const userId = typeof token === 'string' ? userIdFromToken(token) : null;
  if (!userId) { next(new Error('Invalid token')); return; }
  (socket as any).userId = userId;
  next();
});

io.on('connection', (socket) => {
  const userId = (socket as any).userId as string;
  socket.join(`user:${userId}`);

  const sockets = onlineUsers.get(userId) ?? new Set<string>();
  const wasOffline = sockets.size === 0;
  sockets.add(socket.id);
  onlineUsers.set(userId, sockets);

  if (wasOffline) io.emit('user-online', userId);
  socket.emit('online-users', [...onlineUsers.keys()]);

  registerChatHandlers(io, socket, userId);
  registerCallHandlers(io, socket, userId);

  onSafe(socket, 'disconnect', () => {
    const set = onlineUsers.get(userId);
    if (!set) return;
    set.delete(socket.id);
    if (set.size === 0) {
      onlineUsers.delete(userId);
      io.emit('user-offline', userId);
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n🌳 GiaPha server  http://localhost:${PORT}`);
  runStartupChecks();
  startBackupSchedule();
});

import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express, { NextFunction, Request, Response, Router } from 'express';
import { TestServer, testEnv } from './harness';

/**
 * TẠM THỜI. Hai router `routes/families.ts` và `routes/server-admin.ts` đã viết nhưng chưa được
 * gắn vào `src/index.ts` (file đó đang chờ nhánh sao lưu được gộp vào main), nên server thật chưa
 * có `/api/families` và `/api/server-admin`. Để vẫn thử được chúng, hàm này dựng một app Express
 * PHỤ ngay trong tiến trình thử, gắn đúng hai router đó, dùng CHUNG file DB, thư mục uploads và
 * JWT_SECRET với server thật (token lấy từ server thật dùng được ở đây).
 *
 * Giới hạn: app phụ không có socket.io, nên việc ngắt socket / phát sự kiện của hai router này
 * không được thử ở đây. Khi index.ts đã gắn hai router: xoá file này, gọi thẳng server thật.
 */
export interface SideApp {
  /** Dùng thay `server` trong `call` / `expectStatus` để gọi app phụ. */
  server: TestServer;
  /** Đóng app phụ, đóng DB và trả thư mục làm việc. Gọi TRƯỚC `server.stop()`. */
  stop(): Promise<void>;
}

export async function startSideApp(server: TestServer): Promise<SideApp> {
  const previousCwd = process.cwd();
  // Các module của server đọc cwd (data/, uploads/) và biến môi trường NGAY lúc được nạp
  for (const [key, value] of Object.entries(testEnv(0))) {
    if (value !== undefined) process.env[key] = value;
  }
  process.chdir(server.dir);

  const src = path.resolve(__dirname, '..', '..', 'src');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = <T>(file: string): T => require(path.join(src, file)) as T;
  let families: { default: Router };
  let serverAdmin: { default: Router };
  let UserInputError: new (...args: never[]) => Error & { status: number };
  let db: { close(): void };
  try {
    families = load('routes/families');
    serverAdmin = load('routes/server-admin');
    ({ UserInputError } = load<{ UserInputError: typeof UserInputError }>('lib/safe'));
    ({ default: db } = load<{ default: typeof db }>('db/database'));
  } catch (err) {
    process.chdir(previousCwd); // không thì thư mục tạm không xoá được
    throw err;
  }

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/families', families.default);
  app.use('/api/server-admin', serverAdmin.default);
  // Cùng quy tắc với error handler trong index.ts
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof UserInputError) { res.status(err.status).json({ error: err.message }); return; }
    console.error(`[error] ${req.method} ${req.path}`, err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  });

  const listener = http.createServer(app);
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address() as AddressInfo;

  return {
    // Chung mảng serverErrors: phản hồi 5xx của app phụ cũng làm server.stop() báo hỏng
    server: { ...server, url: `http://127.0.0.1:${port}` },
    stop: async () => {
      await new Promise<void>(resolve => listener.close(() => resolve()));
      db.close();
      process.chdir(previousCwd);
    },
  };
}

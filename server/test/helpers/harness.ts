import { spawn, ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database, { Database as Db } from 'better-sqlite3';
import { io, Socket } from 'socket.io-client';
import jwt from 'jsonwebtoken';

/**
 * Bộ thử chạy SERVER THẬT trong một tiến trình con: thư mục làm việc là một thư mục tạm (DB ở
 * `<tạm>/data/giapha.db`, ảnh ở `<tạm>/uploads`), cổng ngẫu nhiên. Mọi biến môi trường mang bí mật
 * được đặt giá trị giả hoặc để trống ngay tại đây, nên dù máy có file `.env` thật thì bộ thử cũng
 * không dùng tới nó (dotenv không ghi đè biến đã đặt, kể cả biến đặt là chuỗi rỗng).
 */

const SERVER_ROOT = path.resolve(__dirname, '..', '..');
const ENTRY = path.join(SERVER_ROOT, 'src', 'index.ts');
const TSX_LOADER = pathToFileURL(require.resolve('tsx')).href;

// Rộng rãi: máy đang chạy nhiều việc khác thì riêng tsx biên dịch server đã mất hàng chục giây
const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 10_000;

export interface TestServer {
  /** Địa chỉ gốc, không có dấu / cuối: http://127.0.0.1:<cổng> */
  url: string;
  /** Thư mục tạm của lần chạy này (chứa data/ và uploads/). */
  dir: string;
  dbPath: string;
  uploadDir: string;
  /** Mở DB chỉ-đọc để đối chiếu dữ liệu. Nơi gọi phải đóng. */
  openDb(): Db;
  /** Những gì server đã in ra, để đưa vào thông báo khi một phép thử hỏng. */
  output(): string;
  /**
   * Dừng server và xoá thư mục tạm. NÉM LỖI (kèm log của server) nếu trong lúc chạy server đã trả
   * một phản hồi 5xx hoặc in ra lỗi không ai bắt: phép thử nào cũng coi đó là hỏng, kể cả khi mọi
   * khẳng định của nó đều đạt. Truyền `allowServerErrors` khi phép thử cố ý gây lỗi máy chủ.
   */
  stop(options?: { allowServerErrors?: boolean }): Promise<void>;
  /** Dừng tiến trình server rồi chạy lại trên CÙNG thư mục (cùng DB, cùng cổng), như một lần Redeploy. */
  restart(): Promise<void>;
  /** `call` ghi lại ở đây mỗi phản hồi 5xx nó nhận được. */
  serverErrors: string[];
}

/**
 * Dòng log cho thấy server gặp lỗi ngoài dự kiến, kể cả lỗi nó tự bắt rồi KHÔNG trả 5xx (socket
 * chat trả { ok: false }, OAuth chuyển hướng). Trigger chặn nổ (family_guard) hay lỗi SQL
 * (SqliteError) luôn là lỗi lập trình, dù ai bắt.
 */
const UNHANDLED_LOG = /\[unhandledRejection\]|\[uncaughtException\]|\[error\] |\[socket\] lỗi|\[chat\] không|\[oauth\].*gặp lỗi|family_guard|SqliteError/;

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/** Dừng tiến trình con và chờ nó thoát hẳn; quá hạn thì giết thẳng. Không làm gì nếu nó đã thoát. */
async function terminate(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return;
  const exited = once(child, 'exit');
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
  try { await exited; } finally { clearTimeout(timer); }
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

/** Bí mật ký JWT của server thử (giả). Bộ thử dùng nó để tự ký token khi cần thử token lạ. */
export const TEST_JWT_SECRET = 'bi-mat-gia-chi-dung-cho-bo-thu';

export function testEnv(port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: TEST_JWT_SECRET,
    SESSION_SECRET: 'bi-mat-phien-gia-chi-dung-cho-bo-thu',
    CLIENT_ORIGIN: 'http://localhost:5101',
    SERVER_BASE: `http://127.0.0.1:${port}`,
    // Một lớp proxy giả: mỗi người dùng thử gửi X-Forwarded-For riêng nên không vướng giới hạn theo IP
    TRUST_PROXY: '1',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    FACEBOOK_APP_ID: '',
    FACEBOOK_APP_SECRET: '',
    OAUTH_REAUTH_STRICT: '',
    GARAGE_ENDPOINT: '',
    GARAGE_KEY_ID: '',
    GARAGE_SECRET_KEY: '',
    GARAGE_BUCKET: '',
    GARAGE_PUBLIC_URL: '',
    DB_BACKUP_KEEP: '0',
    TSX_TSCONFIG_PATH: path.join(SERVER_ROOT, 'tsconfig.json'),
  };
}

async function waitUntilHealthy(url: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    // Chết vì tín hiệu (SIGSEGV của module native, SIGKILL khi hết RAM) thì exitCode vẫn null
    if (hasExited(child)) {
      throw new Error(`Server thử thoát sớm (mã ${child.exitCode}, tín hiệu ${child.signalCode}):\n${output()}`);
    }
    try {
      // Có hạn riêng cho từng lần hỏi: server nhận kết nối mà không trả lời thì vẫn tới được hạn chung
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
      lastError = new Error(`/api/health trả ${res.status}`);
    } catch (err) {
      lastError = err; // chưa nghe cổng: thử lại
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Server thử không sẵn sàng sau ${START_TIMEOUT_MS} ms (${String(lastError)}):\n${output()}`);
}

/**
 * Khởi động một server thử. `prepare` chạy sau khi tạo thư mục tạm và TRƯỚC khi server chạy, để
 * đặt sẵn một DB vào `<dir>/data/giapha.db`. Mặc định không đặt gì: server tự dựng một DB mới
 * tinh và tự đưa nó về cấu trúc nhiều gia đình, đúng như lần chạy đầu trên một máy chủ mới.
 */
export async function startServer(
  prepare: (dir: string) => void | Promise<void> = () => undefined,
): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'giapha-thu-'));
  const dbPath = path.join(dir, 'data', 'giapha.db');
  const uploadDir = path.join(dir, 'uploads');
  // Dọn thư mục tạm. Trên Windows đôi lúc thư mục còn bị khoá thêm vài giây sau khi mọi tiến
  // trình đã đóng file (EPERM / EBUSY, nhất là ở các file thử nạp module của server ngay trong
  // tiến trình thử): đó không phải lỗi của thứ đang được thử, nên chỉ cảnh báo và để hệ điều hành
  // dọn thư mục tạm sau. Lỗi khác vẫn ném ra.
  const removeDir = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') throw err;
      console.warn(`[thử] chưa xoá được thư mục tạm ${dir} (${code}), để lại cho hệ điều hành dọn`);
    }
  };

  let child: ChildProcess | null = null;
  const chunks: string[] = [];
  const output = () => chunks.join('');

  try {
    await prepare(dir);
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const launch = async (): Promise<ChildProcess> => {
      const proc = spawn(process.execPath, ['--import', TSX_LOADER, ENTRY], {
        cwd: dir,
        env: testEnv(port),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc; // gán ngay: khởi động hỏng thì nơi gọi (khối catch bên dưới, restart) vẫn dừng được nó
      proc.stdout?.on('data', (d: Buffer) => chunks.push(d.toString()));
      proc.stderr?.on('data', (d: Buffer) => chunks.push(d.toString()));
      await waitUntilHealthy(url, proc, output);
      return proc;
    };
    let running = await launch();

    const serverErrors: string[] = [];
    /** Server tự thoát giữa phép thử (ngoại lệ không ai bắt làm sập tiến trình) thì không để lại
     *  dòng log nào có tiền tố nhận ra được, chỉ có mã thoát: phải ghi lại TRƯỚC khi dừng nó. */
    let diedOnItsOwn: string | null = null;
    /** Tiến trình trong `running` đã bị chính bộ thử dừng (restart hỏng): không phải "tự thoát". */
    let stoppedByHarness = false;
    const noteIfDead = () => {
      if (!stoppedByHarness && hasExited(running)) diedOnItsOwn ??= `server đã tự thoát (mã ${running.exitCode}, tín hiệu ${running.signalCode})`;
    };
    const restart = async (): Promise<void> => {
      noteIfDead(); // chỉ tính lần tự thoát TRƯỚC khi chính bộ thử dừng nó ở dòng dưới
      await terminate(running);
      try {
        running = await launch();
        stoppedByHarness = false; // server mới đang chạy: nó tự thoát thì phải được ghi nhận
      } catch (err) {
        // Server mới không lên: dừng nó, và để `running` trỏ vào nó (đã chết do bộ thử dừng) thay
        // vì tiến trình cũ, kẻo stop() bỏ sót tiến trình mới hoặc báo nhầm "server đã tự thoát".
        if (child) {
          await terminate(child);
          running = child;
        }
        stoppedByHarness = true;
        throw err;
      }
    };
    const stop = async (options: { allowServerErrors?: boolean } = {}): Promise<void> => {
      noteIfDead();
      await terminate(running);
      removeDir();
      if (options.allowServerErrors) return;
      const logged = output().split('\n').filter(line => UNHANDLED_LOG.test(line));
      if (diedOnItsOwn || serverErrors.length || logged.length) {
        throw new Error(
          `Server thử đã gặp lỗi máy chủ trong lúc chạy (${serverErrors.length} phản hồi 5xx, ${logged.length} dòng lỗi` +
          `${diedOnItsOwn ? `, ${diedOnItsOwn}` : ''}):\n` +
          [...serverErrors, ...logged].slice(0, 20).join('\n') + `\n--- log của server ---\n${output().slice(-8000)}`
        );
      }
    };

    return {
      url, dir, dbPath, uploadDir, output, stop, restart, serverErrors,
      openDb: () => new Database(dbPath, { readonly: true, fileMustExist: true }),
    };
  } catch (err) {
    // Không để lại tiến trình hay thư mục tạm khi khởi động hỏng
    if (child) await terminate(child);
    removeDir();
    throw err;
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

export interface ApiResult<T = any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  status: number;
  body: T;
  /** Nguyên văn phản hồi: dùng để dò xem có lọt dữ liệu của gia đình khác không. */
  text: string;
}

export interface Actor {
  token: string;
  /** IP giả của người này (xem TRUST_PROXY ở trên). */
  ip: string;
}

let nextIp = 1;
/** Một IP giả chưa ai dùng trong lần chạy này. */
export function freshIp(): string {
  const n = nextIp++;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}

export async function call<T = any>( // eslint-disable-line @typescript-eslint/no-explicit-any
  server: TestServer,
  method: string,
  route: string,
  opts: { as?: Actor | null; body?: unknown; form?: FormData; headers?: Record<string, string> } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.as) {
    headers.Authorization = `Bearer ${opts.as.token}`;
    headers['X-Forwarded-For'] = opts.as.ip;
  } else if (!headers['X-Forwarded-For']) {
    headers['X-Forwarded-For'] = freshIp();
  }
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${server.url}${route}`, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; } // phản hồi không phải JSON (vd. file ảnh, "Unauthorized")
  }
  if (res.status >= 500) server.serverErrors.push(`${method} ${route} → ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, body: parsed as T, text };
}

export interface Registered extends Actor {
  id: string;
  email: string;
  password: string;
  name: string;
}

let nextUser = 1;

/** Đăng ký một tài khoản mới bằng email + mật khẩu. Ném lỗi nếu server không trả 201. */
export async function register(server: TestServer, name: string): Promise<Registered> {
  const n = nextUser++;
  const email = `thu${n}.${Date.now()}@example.test`;
  const password = `mat-khau-thu-${n}`;
  const ip = freshIp();
  const res = await call(server, 'POST', '/api/auth/register', {
    body: { name, email, password },
    headers: { 'X-Forwarded-For': ip },
  });
  if (res.status !== 201) {
    throw new Error(`Đăng ký "${name}" trả ${res.status}: ${res.text}\n--- log của server ---\n${server.output().slice(-4000)}`);
  }
  return { id: res.body.user.id, token: res.body.token, ip, email, password, name };
}

/** Đăng nhập lại bằng email + mật khẩu: token mới, mở gia đình mặc định của người đó. */
export async function login(server: TestServer, who: Registered): Promise<Registered> {
  const res = await call(server, 'POST', '/api/auth/login', {
    body: { email: who.email, password: who.password },
    headers: { 'X-Forwarded-For': who.ip },
  });
  if (res.status !== 200) throw new Error(`Đăng nhập "${who.name}" trả ${res.status}: ${res.text}`);
  return { ...who, token: res.body.token };
}

// ── Gia đình ─────────────────────────────────────────────────────────────────

export interface TestFamily { id: string; name: string }

/**
 * Tạo một gia đình với `founder` là admin bằng đúng đường người dùng thật đi (POST /api/families),
 * trả về gia đình và token MỚI của founder (mở gia đình đó).
 */
export async function createFamily(
  server: TestServer, founder: Registered, name: string,
): Promise<{ family: TestFamily; founder: Registered }> {
  const res = await call(server, 'POST', '/api/families', { as: founder, body: { name } });
  if (res.status !== 201) throw new Error(`"${founder.name}" tạo gia đình "${name}" trả ${res.status}: ${res.text}`);
  return {
    family: { id: res.body.family_id, name: res.body.family_name },
    founder: { ...founder, token: res.body.token },
  };
}

/** Đổi gia đình đang mở: trả về cùng người đó với token của gia đình `familyId`. */
export async function switchFamily(server: TestServer, who: Registered, familyId: string): Promise<Registered> {
  const res = await call(server, 'POST', '/api/auth/switch-family', { as: who, body: { family_id: familyId } });
  if (res.status !== 200) throw new Error(`"${who.name}" chuyển sang gia đình ${familyId} trả ${res.status}: ${res.text}`);
  return { ...who, token: res.body.token };
}

/**
 * Đưa `newcomer` vào gia đình đang mở của `inviter` bằng đúng đường người dùng thật đi: link mời.
 * Trả về newcomer với token của gia đình đó.
 */
export async function joinByInvite(
  server: TestServer, inviter: Registered, newcomer: Registered, relationType?: string,
): Promise<Registered> {
  const created = await call(server, 'POST', '/api/invites', { as: inviter, body: { relation_type: relationType } });
  if (created.status !== 201) throw new Error(`"${inviter.name}" tạo lời mời trả ${created.status}: ${created.text}`);
  const accepted = await call(server, 'POST', `/api/invites/accept/${created.body.token}`, { as: newcomer });
  if (accepted.status !== 200) throw new Error(`"${newcomer.name}" nhận lời mời trả ${accepted.status}: ${accepted.text}`);
  return { ...newcomer, token: accepted.body.token };
}

/** Ký một token bằng bí mật của server thử, với nội dung tuỳ ý (token kiểu cũ, token nêu gia đình lạ…). */
export function forgeToken(payload: Record<string, unknown>): string {
  // Nội dung tự nêu `exp` thì dùng đúng hạn đó (jsonwebtoken không cho vừa có exp vừa có expiresIn)
  return 'exp' in payload ? jwt.sign(payload, TEST_JWT_SECRET) : jwt.sign(payload, TEST_JWT_SECRET, { expiresIn: '1h' });
}

/** Chạy `fn` với một kết nối GHI vào DB của server thử (để dựng tình huống không có route nào tạo ra). */
export function writeDb<T>(server: TestServer, fn: (db: Db) => T): T {
  const db = new Database(server.dbPath, { fileMustExist: true });
  try {
    db.pragma('foreign_keys = ON');
    return fn(db);
  } finally {
    db.close();
  }
}

// ── Socket ───────────────────────────────────────────────────────────────────

export interface TestSocket {
  socket: Socket;
  /** Mọi sự kiện đã nhận, theo thứ tự. */
  events: { event: string; args: unknown[] }[];
  /** Các lần nhận sự kiện `event`. */
  received(event: string): unknown[][];
  /** Chờ tới khi nhận sự kiện `event` (kể cả đã nhận trước đó). Ném lỗi khi quá giờ. */
  waitFor(event: string, timeoutMs?: number): Promise<unknown[]>;
  close(): void;
}

/** Nối socket bằng token. Ném lỗi nếu server từ chối bắt tay. */
export async function connectSocket(server: TestServer, actor: Actor): Promise<TestSocket> {
  const socket = io(server.url, {
    auth: { token: actor.token },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    extraHeaders: { 'X-Forwarded-For': actor.ip },
  });
  const events: { event: string; args: unknown[] }[] = [];
  const waiters: { event: string; resolve: (args: unknown[]) => void }[] = [];
  socket.onAny((event: string, ...args: unknown[]) => {
    events.push({ event, args });
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].event === event) waiters.splice(i, 1)[0].resolve(args);
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (err: Error) => reject(new Error(`Socket bị từ chối: ${err.message}`)));
  });

  return {
    socket,
    events,
    received: (event) => events.filter(e => e.event === event).map(e => e.args),
    waitFor: (event, timeoutMs = 3000) => {
      const seen = events.find(e => e.event === event);
      if (seen) return Promise.resolve(seen.args);
      return new Promise<unknown[]>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Không nhận được sự kiện "${event}" sau ${timeoutMs} ms`)),
          timeoutMs,
        );
        waiters.push({ event, resolve: (args) => { clearTimeout(timer); resolve(args); } });
      });
    },
    close: () => { socket.close(); },
  };
}

/** Cho các sự kiện socket đang trên đường có thời gian tới nơi trước khi khẳng định "không nhận được". */
export const settle = (ms = 300): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

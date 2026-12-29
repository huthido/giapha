import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startServer, testEnv, TestServer } from './helpers/harness';

/**
 * Kiểm thử CẤU TRÚC: không thử một hành vi cụ thể mà chặn việc "quên" khi thêm mã mới.
 *  1. Route nào cũng phải đi qua requireFamily / requireFamilyAdmin / requireServerAdmin, trừ
 *     những route ghi rõ tên và lý do ở NO_FAMILY_GUARD bên dưới.
 *  2. Không nơi nào phát sự kiện socket cho mọi kết nối (io.emit); chỉ được phát qua socket/rooms.ts.
 *  3. Quyền admin toàn máy chủ kiểu cũ (isAdmin / requireAdmin đọc users.role) không quay lại.
 */

const SRC = path.resolve(__dirname, '..', 'src');
// Bỏ \r: file trên Windows có thể xuống dòng kiểu CRLF, làm trượt các mẫu neo cuối dòng
const read = (file: string): string => fs.readFileSync(path.join(SRC, file), 'utf8').replace(/\r\n/g, '\n');

function sourceFiles(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [path.relative(SRC, full).replace(/\\/g, '/')] : [];
  });
}

// ── 1. Route và lớp chặn theo gia đình ───────────────────────────────────────────────────────

/** Route KHÔNG cần đang mở một gia đình, kèm lý do. Thêm route vào đây là một quyết định có chủ ý. */
const NO_FAMILY_GUARD: Record<string, { login: boolean; why: string }> = {
  'POST /api/auth/register': { login: false, why: 'chưa có tài khoản' },
  'POST /api/auth/login': { login: false, why: 'chưa đăng nhập' },
  'GET /api/auth/me': { login: true, why: 'tài khoản chưa có gia đình vẫn phải đọc được phiên của mình' },
  'POST /api/auth/switch-family': { login: true, why: 'chọn gia đình để mở; tự kiểm tư cách thành viên' },
  'POST /api/auth/change-password': { login: true, why: 'mật khẩu là của tài khoản, không của gia đình nào' },
  'POST /api/auth/reauth/start': { login: true, why: 'xác thực lại danh tính của chính tài khoản' },
  'GET /api/auth/google': { login: false, why: 'bắt đầu đăng nhập Google' },
  'GET /api/auth/google/reauth': { login: false, why: 'chuyển hướng xác thực lại (lượt đã cấp ở reauth/start)' },
  'GET /api/auth/google/callback': { login: false, why: 'Google gọi về' },
  'GET /api/auth/facebook': { login: false, why: 'bắt đầu đăng nhập Facebook' },
  'GET /api/auth/facebook/reauth': { login: false, why: 'chuyển hướng xác thực lại (lượt đã cấp ở reauth/start)' },
  'GET /api/auth/facebook/callback': { login: false, why: 'Facebook gọi về' },
  'GET /api/families': { login: true, why: 'danh sách gia đình của chính mình' },
  'POST /api/families': { login: true, why: 'tài khoản chưa có gia đình tạo gia đình đầu tiên' },
  'GET /api/invites/preview/:token': { login: false, why: 'xem lời mời trước khi đăng ký; chỉ trả tên người mời và tên gia đình' },
  'POST /api/invites/accept/:token': { login: true, why: 'vào gia đình bằng lời mời khi chưa ở gia đình đó' },
  'GET /api/shares/view/:token': { login: false, why: 'link chia sẻ cây công khai theo thiết kế; lọc theo gia đình của link' },
};

/**
 * TẠM THỜI: hai router đã viết nhưng index.ts (đang chờ nhánh sao lưu gộp vào main) chưa gắn.
 * Khi index.ts đã gắn chúng thì xoá danh sách này: mọi file trong routes/ phải được gắn thật.
 */
const NOT_MOUNTED_YET: Record<string, string> = {
  'families.ts': '/api/families',
  'server-admin.ts': '/api/server-admin',
};
/** File trong routes/ không phải router (chỉ xuất hàm xử lý cho index.ts dùng). */
const NOT_A_ROUTER = new Set(['files.ts']);

/** Đường gắn của từng file router, đọc từ chính index.ts. */
function mountsFromIndex(): Map<string, string> {
  const index = read('index.ts');
  const fileOfImport = new Map<string, string>();
  for (const m of index.matchAll(/^import (\w+)(?:, \{[^}]*\})? from '\.\/routes\/([\w-]+)';/gm)) fileOfImport.set(m[1], `${m[2]}.ts`);
  const mounts = new Map<string, string>();
  for (const m of index.matchAll(/^app\.use\('(\/api\/[\w/-]+)', (\w+)\);/gm)) {
    const file = fileOfImport.get(m[2]);
    if (file) mounts.set(file, m[1]);
  }
  return mounts;
}

interface Layer {
  handle: unknown;
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: unknown }[] };
}

let server: TestServer;
let previousCwd: string;
let closeDb: () => void = () => {};
/** "METHOD /api/..." → các hàm đứng trước handler của route đó (kể cả router.use phía trên). */
const routes = new Map<string, unknown[]>();
let auth: Record<'verifyJWT' | 'requireFamily' | 'requireFamilyAdmin' | 'requireServerAdmin', unknown>;

before(async () => {
  server = await startServer();
  // Nạp các router ngay trong tiến trình thử để duyệt bảng route của Express. Module của server
  // đọc cwd (data/, uploads/) và biến môi trường lúc được nạp → trỏ vào thư mục của server thử.
  previousCwd = process.cwd();
  for (const [key, value] of Object.entries(testEnv(0))) {
    if (value !== undefined) process.env[key] = value;
  }
  process.chdir(server.dir);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = <T>(file: string): T => require(path.join(SRC, file)) as T;
  const db = load<{ default: { close(): void } }>('db/database').default;
  closeDb = () => db.close();
  auth = load('middleware/auth');

  const mounts = new Map([...mountsFromIndex(), ...Object.entries(NOT_MOUNTED_YET)]);
  for (const [file, mount] of mounts) {
    const router = load<{ default: { stack: Layer[] } }>(`routes/${file.replace(/\.ts$/, '')}`).default;
    const routerLevel: unknown[] = [];
    for (const layer of router.stack) {
      if (!layer.route) { routerLevel.push(layer.handle); continue; }
      const handles = [...routerLevel, ...layer.route.stack.map(l => l.handle)];
      const suffix = layer.route.path === '/' ? '' : layer.route.path;
      for (const method of Object.keys(layer.route.methods)) {
        routes.set(`${method.toUpperCase()} ${mount}${suffix}`, handles);
      }
    }
  }
});

after(async () => {
  closeDb();
  process.chdir(previousCwd);
  await server.stop();
});

test('mọi file trong routes/ đều được gắn (hoặc nằm trong danh sách chờ gắn có ghi rõ)', () => {
  const mounted = mountsFromIndex();
  for (const file of fs.readdirSync(path.join(SRC, 'routes'))) {
    if (NOT_A_ROUTER.has(file)) continue;
    assert.ok(mounted.has(file) || file in NOT_MOUNTED_YET, `routes/${file} chưa được gắn trong index.ts nên không được kiểm ở đây`);
  }
  for (const file of Object.keys(NOT_MOUNTED_YET)) {
    assert.ok(!mounted.has(file), `routes/${file} đã được gắn trong index.ts: xoá nó khỏi NOT_MOUNTED_YET`);
  }
});

test('route nào cũng qua lớp chặn theo gia đình, trừ các route ghi rõ lý do', () => {
  assert.ok(routes.size > 60, `chỉ tìm thấy ${routes.size} route: cách duyệt bảng route đã hỏng`);
  const guards = [auth.requireFamily, auth.requireFamilyAdmin, auth.requireServerAdmin];
  const missing: string[] = [];
  for (const [route, handles] of routes) {
    const guarded = handles.some(h => guards.includes(h));
    const exempt = NO_FAMILY_GUARD[route];
    if (guarded) {
      assert.ok(!exempt, `${route} đã có lớp chặn theo gia đình: xoá nó khỏi NO_FAMILY_GUARD`);
      continue;
    }
    if (!exempt) { missing.push(route); continue; }
    if (exempt.login) {
      assert.ok(handles.includes(auth.verifyJWT), `${route} được ghi là "chỉ cần đăng nhập" nhưng không qua verifyJWT`);
    }
  }
  assert.deepEqual(missing, [], 'Các route này không qua requireFamily / requireFamilyAdmin / requireServerAdmin và không nằm trong NO_FAMILY_GUARD');
});

test('danh sách route được miễn không có dòng thừa', () => {
  for (const route of Object.keys(NO_FAMILY_GUARD)) {
    assert.ok(routes.has(route), `NO_FAMILY_GUARD có "${route}" nhưng không còn route nào như vậy`);
  }
});

// ── 2. Không phát sự kiện cho mọi kết nối ────────────────────────────────────────────────────

const BROADCAST = /\b_?io\??\.(?:sockets\.)?emit\(|\bsocket\.broadcast\.emit\(/;

function broadcastsIn(file: string): string[] {
  return read(file).split('\n')
    .map((line, i) => ({ line: line.trim(), at: `${file}:${i + 1}` }))
    .filter(({ line }) => BROADCAST.test(line) && !line.startsWith('//') && !line.startsWith('*'))
    .map(({ line, at }) => `${at}  ${line}`);
}

test('không file nào phát sự kiện socket cho mọi kết nối (chỉ được phát qua socket/rooms.ts)', () => {
  const found = sourceFiles()
    .filter(file => file !== 'socket/rooms.ts' && file !== 'index.ts')
    .flatMap(broadcastsIn);
  assert.deepEqual(found, []);
});

test('index.ts không còn io.emit', { todo: 'index.ts chờ nhánh sao lưu gộp vào main; socket/presence.ts registerPresence đã sẵn để thay' }, () => {
  assert.deepEqual(broadcastsIn('index.ts'), []);
});

// ── 3. Quyền admin toàn máy chủ kiểu cũ ──────────────────────────────────────────────────────

test('không còn isAdmin / requireAdmin đọc quyền admin toàn máy chủ', () => {
  const found = sourceFiles().flatMap(file => read(file).split('\n')
    .map((line, i) => ({ line, at: `${file}:${i + 1}` }))
    .filter(({ line }) => /\b(?:isAdmin|requireAdmin)\b/.test(line))
    .map(({ line, at }) => `${at}  ${line.trim()}`));
  assert.deepEqual(found, []);
});

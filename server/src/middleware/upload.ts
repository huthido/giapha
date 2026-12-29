import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import sharp from 'sharp';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import {
  GARAGE_ENDPOINT, GARAGE_REGION, GARAGE_KEY_ID,
  GARAGE_SECRET_KEY, GARAGE_BUCKET, GARAGE_PUBLIC_URL,
  garageEnabled,
} from '../config';
import { UserInputError } from '../lib/safe';

export const UPLOAD_DIR = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ── S3 client cho Garage ─────────────────────────────────────────────────────

const s3 = garageEnabled
  ? new S3Client({
      endpoint: GARAGE_ENDPOINT,
      region: GARAGE_REGION,
      credentials: { accessKeyId: GARAGE_KEY_ID, secretAccessKey: GARAGE_SECRET_KEY },
      forcePathStyle: true, // Garage dùng path-style: endpoint/bucket/key
    })
  : null;

const garageBase = (): string => (GARAGE_PUBLIC_URL || `${GARAGE_ENDPOINT}/${GARAGE_BUCKET}`).replace(/\/$/, '');

function garagePublicUrl(key: string): string {
  return `${garageBase()}/${key}`;
}

/**
 * Tên object trên Garage của một URL do CHÍNH server này cấp (`<địa chỉ công khai>/<uuid>.webp`);
 * null với mọi URL khác (video YouTube trong bài viết, ảnh đại diện từ Google/Facebook, URL lưu
 * trên đĩa) và khi Garage không được cấu hình. Chỉ những URL này mới được phép xoá trên Garage.
 */
export function garageKeyOf(url: unknown): string | null {
  if (!garageEnabled || typeof url !== 'string') return null;
  const prefix = `${garageBase()}/`;
  if (!url.startsWith(prefix)) return null;
  const key = url.slice(prefix.length);
  return /^[A-Za-z0-9._-]+$/.test(key) && key !== '.' && key !== '..' ? key : null;
}

// ── Multer — nhận file vào disk tạm ─────────────────────────────────────────

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename:    (_req, _file, cb) => cb(null, `${uuidv4()}.tmp`),
});

const IMAGE_MIME = /^image\/(jpeg|png|gif|webp)$/;
const IMAGE_EXT  = /\.(jpe?g|png|gif|webp)$/i;

const fileFilter = (_req: Express.Request, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const extOk  = IMAGE_EXT.test(path.extname(file.originalname));
  const mimeOk = IMAGE_MIME.test(file.mimetype);
  extOk && mimeOk ? cb(null, true) : cb(new UserInputError('Chỉ hỗ trợ ảnh (JPEG, PNG, GIF, WebP)'));
};

export const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter,
});

/**
 * Xoá các file tạm multer đã ghi xuống đĩa khi yêu cầu bị từ chối trước lúc xử lý ảnh (không có
 * quyền, album không tồn tại…): không thì mỗi yêu cầu bị từ chối để lại file rác trong uploads/.
 */
export function discardTempFiles(files: readonly Express.Multer.File[] | undefined): void {
  for (const file of files ?? []) {
    fs.unlink(file.path, (err) => {
      if (err && err.code !== 'ENOENT') console.warn(`[upload] không xoá được file tạm ${file.path}:`, err);
    });
  }
}

// ── Image processing presets ─────────────────────────────────────────────────

export type ImagePreset = 'avatar' | 'cover' | 'post' | 'photo';

const PRESETS: Record<ImagePreset, { w: number; h: number; fit: keyof sharp.FitEnum; q: number }> = {
  avatar: { w: 512,  h: 512,  fit: 'cover',  q: 80 },
  cover:  { w: 1920, h: 600,  fit: 'cover',  q: 85 },
  post:   { w: 1920, h: 1920, fit: 'inside', q: 85 },
  photo:  { w: 1920, h: 1920, fit: 'inside', q: 85 },
};

/**
 * Nhận file tạm từ multer:
 * 1. Sharp resize + chuyển WebP
 * 2. Nếu Garage configured → upload lên Garage, xóa file local → trả URL https://...
 *    Ngược lại → giữ file local → trả /uploads/...
 */
export async function processImage(tmpPath: string, preset: ImagePreset): Promise<string> {
  const { w, h, fit, q } = PRESETS[preset];
  const key     = `${path.basename(tmpPath, '.tmp')}.webp`;
  const outPath = path.join(UPLOAD_DIR, key);

  // Đọc file tạm vào bộ nhớ rồi xoá nó NGAY, sau đó mới đưa dữ liệu cho sharp. libvips giữ file
  // đầu vào mở (bộ đệm của nó, và cả khi giải mã hỏng giữa chừng); trên Windows file đang mở
  // không xoá được nên .tmp nằm lại. File tối đa 20MB (giới hạn của multer) nên đọc cả vào bộ nhớ
  // là chấp nhận được. Không đọc được file tạm là lỗi phía server: ném nguyên (500 có log).
  let input: Buffer;
  try {
    input = await fs.promises.readFile(tmpPath);
  } finally {
    removeQuietly(tmpPath);
  }

  let webpBuffer: Buffer;
  try {
    webpBuffer = await sharp(input)
      .rotate()
      .resize(w, h, { fit, withoutEnlargement: true })
      .webp({ quality: q })
      .toBuffer();
  } catch (err) {
    // Chỉ lỗi GIẢI MÃ ảnh (file hỏng, không đúng định dạng, quá lớn) mới là lỗi của người gửi
    // (400, thông báo dễ hiểu). Mọi lỗi khác (hết bộ nhớ…) là lỗi phía server: ném nguyên để
    // error handler chung ghi log và trả 500.
    const message = (err as Error)?.message ?? '';
    if (!BAD_IMAGE.test(message) || SERVER_FAULT.test(message)) throw err;
    console.warn('[upload] ảnh không đọc được:', (err as Error).message);
    throw new UserInputError('Có ảnh không đọc được hoặc không đúng định dạng');
  }


  if (garageEnabled && s3) {
    await s3.send(new PutObjectCommand({
      Bucket:      GARAGE_BUCKET,
      Key:         key,
      Body:        webpBuffer,
      ContentType: 'image/webp',
    }));
    return garagePublicUrl(key);
  }

  // Fallback: lưu disk
  try {
    fs.writeFileSync(outPath, webpBuffer);
  } catch (err) {
    removeQuietly(outPath); // đĩa đầy giữa chừng: không để lại file cụt
    throw err;
  }
  return `/uploads/${key}`;
}

/**
 * Thông báo của sharp / libvips khi DỮ LIỆU ảnh không giải mã được. libvips ghi tên bộ giải mã ở
 * đầu câu ("pngload: libspng read error", "VipsJpeg: premature end of JPEG image", "webp: unable
 * to parse image"), sharp thêm "Input file has corrupt header" / "contains unsupported image
 * format" — đã chạy thử với PNG, JPEG, WebP bị cắt cụt và bị làm hỏng.
 */
const BAD_IMAGE = /\b(?:png|jpe?g|webp|gif|heif|tiff|svg)\w*load\w*:|\b(?:VipsJpeg|vipspng|webp|gif|libspng|libpng|nsgif):|Input (?:file|buffer) (?:has corrupt header|contains unsupported image format)|exceeds pixel limit|premature end|corrupt|truncated/i;
/** Dấu hiệu sự cố phía máy chủ dù câu lỗi có mang tên bộ giải mã: không đổ cho ảnh của người gửi. */
const SERVER_FAULT = /out of memory|unable to open|permission denied|no such file|too many open files/i;

function removeQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[upload] không xoá được ${filePath}:`, err);
  }
}

/**
 * Bỏ các ảnh ĐÃ xử lý xong (URL do processImage trả về) khi rốt cuộc chúng không được dùng: một
 * ảnh khác trong cùng lô bị lỗi, nơi nhận (album…) đã biến mất trong lúc xử lý, hoặc cả gia đình
 * bị xoá. URL không phải của server này (xem garageKeyOf) bị bỏ qua. Không ném lỗi: đây là dọn
 * dẹp; mỗi lần xoá không được ghi log và được đếm vào số trả về.
 */
export async function discardProcessed(urls: readonly string[]): Promise<{ removed: number; failed: number }> {
  let removed = 0;
  let failed = 0;
  for (const url of urls) {
    if (url.startsWith('/uploads/')) {
      removeQuietly(path.join(UPLOAD_DIR, path.basename(url)));
      removed++;
      continue;
    }
    const key = garageKeyOf(url);
    if (!key || !s3) continue;
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: GARAGE_BUCKET, Key: key }));
      removed++;
    } catch (err) {
      failed++;
      console.warn(`[upload] không xoá được ${key} trên Garage:`, (err as Error).message);
    }
  }
  return { removed, failed };
}

/**
 * Xử lý nhiều file cùng lúc: được cả lô hoặc không được gì. Một ảnh lỗi thì các file tạm còn lại
 * và các ảnh đã xử lý xong của lô đó bị xoá (không để lại file không ai trỏ tới), rồi ném lại lỗi
 * (ưu tiên lỗi máy chủ để sự cố hạ tầng không bị che sau một câu "ảnh hỏng"): ảnh hỏng →
 * UserInputError (400); lỗi khác (đĩa đầy, Garage ngừng chạy) → 500 có log. Mọi lỗi của lô đều
 * được ghi log ở đây, vì chỉ một lỗi được ném ra.
 */
export async function processFiles(
  files: Express.Multer.File[],
  preset: ImagePreset,
): Promise<string[]> {
  const results = await Promise.allSettled(files.map(f => processImage(f.path, preset)));
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (!failures.length) return results.map(r => (r as PromiseFulfilledResult<string>).value);

  for (const file of files) removeQuietly(file.path);
  await discardProcessed(results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : [])));
  const serverFailures = failures.filter(f => !(f.reason instanceof UserInputError));
  for (const f of serverFailures) console.error('[upload] xử lý ảnh thất bại:', f.reason);
  throw (serverFailures[0] ?? failures[0]).reason;
}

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

function garagePublicUrl(key: string): string {
  const base = GARAGE_PUBLIC_URL || `${GARAGE_ENDPOINT}/${GARAGE_BUCKET}`;
  return `${base.replace(/\/$/, '')}/${key}`;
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

  let webpBuffer: Buffer;
  try {
    webpBuffer = await sharp(tmpPath)
      .rotate()
      .resize(w, h, { fit, withoutEnlargement: true })
      .webp({ quality: q })
      .toBuffer();
  } catch (err) {
    // File tạm còn đó mà sharp không đọc được: ảnh hỏng / không đúng định dạng → lỗi của người
    // gửi (400, thông báo dễ hiểu). File tạm đã mất thì là lỗi phía server: ném nguyên lỗi để
    // error handler chung ghi log và trả 500.
    const badImage = fs.existsSync(tmpPath);
    removeQuietly(tmpPath);
    if (!badImage) throw err;
    console.warn('[upload] ảnh không đọc được:', (err as Error).message);
    throw new UserInputError('Có ảnh không đọc được hoặc không đúng định dạng');
  }

  fs.unlinkSync(tmpPath); // xóa file .tmp dù upload local hay Garage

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
  fs.writeFileSync(outPath, webpBuffer);
  return `/uploads/${key}`;
}

function removeQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[upload] không xoá được ${filePath}:`, err);
  }
}

/**
 * Bỏ các ảnh ĐÃ xử lý xong (URL do processImage trả về) khi rốt cuộc chúng không được dùng: một
 * ảnh khác trong cùng lô bị lỗi, hoặc nơi nhận (album…) đã biến mất trong lúc xử lý. Không ném
 * lỗi: đây là dọn dẹp, lỗi dọn chỉ ghi log.
 */
export async function discardProcessed(urls: readonly string[]): Promise<void> {
  for (const url of urls) {
    if (url.startsWith('/uploads/')) {
      removeQuietly(path.join(UPLOAD_DIR, path.basename(url)));
    } else if (garageEnabled && s3) {
      const key = url.slice(url.lastIndexOf('/') + 1);
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: GARAGE_BUCKET, Key: key }));
      } catch (err) {
        console.warn(`[upload] không xoá được ${key} trên Garage:`, (err as Error).message);
      }
    }
  }
}

/**
 * Xử lý nhiều file cùng lúc: được cả lô hoặc không được gì. Một ảnh lỗi thì các file tạm còn lại
 * và các ảnh đã xử lý xong của lô đó bị xoá (không để lại file không ai trỏ tới), rồi ném lại lỗi
 * đầu tiên: ảnh hỏng → UserInputError (400); lỗi khác (đĩa đầy, Garage ngừng chạy) → 500 có log.
 */
export async function processFiles(
  files: Express.Multer.File[],
  preset: ImagePreset,
): Promise<string[]> {
  const results = await Promise.allSettled(files.map(f => processImage(f.path, preset)));
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (!failure) return results.map(r => (r as PromiseFulfilledResult<string>).value);

  for (const file of files) removeQuietly(file.path);
  await discardProcessed(results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : [])));
  throw failure.reason;
}

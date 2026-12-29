import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBadImageError } from '../src/lib/image-errors';

// Câu lỗi lấy từ sharp 0.34 / libvips khi chạy thử thật (ảnh cắt cụt, ảnh bị làm hỏng, file
// không phải ảnh) và câu lỗi chuẩn của các thư viện giải mã khi thiếu tài nguyên.
test('lỗi do dữ liệu ảnh là lỗi của người gửi', () => {
  for (const message of [
    'pngload_buffer: end of stream',
    'pngload: libspng read error',
    'VipsJpeg: premature end of JPEG image',
    'Input buffer has corrupt header: VipsJpeg: Bogus marker length',
    'Input buffer has corrupt header: webp: unable to parse image',
    'Input buffer contains unsupported image format',
    'Input image exceeds pixel limit',
  ]) assert.equal(isBadImageError(new Error(message)), true, message);
});

test('sự cố phía máy chủ không bị đổ cho ảnh của người gửi', () => {
  for (const message of [
    'VipsJpeg: Insufficient memory (case 4)',
    'pngload_buffer: out of memory',
    'vips_tracked_malloc: out of memory --- size == 48MB',
    'webpload_buffer: unable to allocate 64 bytes',
    'Input file is missing: uploads/x.tmp',
    "EACCES: permission denied, open 'uploads/x.tmp'",
    'EMFILE: too many open files',
    'connect ECONNREFUSED 127.0.0.1:3900',
    '',
  ]) assert.equal(isBadImageError(new Error(message)), false, message);
  assert.equal(isBadImageError('không phải Error'), false);
});

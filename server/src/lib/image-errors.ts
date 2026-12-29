/**
 * Phân loại câu lỗi của sharp / libvips khi xử lý ảnh tải lên: lỗi do DỮ LIỆU ảnh (file hỏng,
 * tải dở, không đúng định dạng, quá lớn) là lỗi của người gửi → 400 với lời dễ hiểu; mọi lỗi khác
 * là sự cố phía máy chủ → ném nguyên để error handler chung ghi log và trả 500.
 *
 * Module này không nạp gì khác để phép thử gọi thẳng được.
 */

/**
 * Câu lỗi khi dữ liệu ảnh không giải mã được. libvips ghi tên bộ giải mã ở đầu câu
 * ("pngload_buffer: end of stream", "VipsJpeg: premature end of JPEG image", "webp: unable to
 * parse image"), sharp thêm "Input buffer has corrupt header" / "contains unsupported image
 * format" — đã chạy thử với PNG, JPEG, WebP bị cắt cụt và bị làm hỏng.
 */
const BAD_IMAGE = /\b(?:png|jpe?g|webp|gif|heif|tiff|svg)\w*load\w*:|\b(?:VipsJpeg|vipspng|webp|gif|libspng|libpng|nsgif):|Input (?:file|buffer) (?:has corrupt header|contains unsupported image format)|exceeds pixel limit|premature end|corrupt|truncated/i;

/** Dấu hiệu sự cố phía máy chủ dù câu lỗi có mang tên bộ giải mã: không đổ cho ảnh của người gửi. */
const SERVER_FAULT = /out of memory|insufficient memory|(?:unable|cannot|failed) to allocate|unable to open|permission denied|no such file|too many open files/i;

/** true khi câu lỗi cho thấy chính ảnh của người gửi hỏng, không phải máy chủ gặp sự cố. */
export function isBadImageError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : '';
  return BAD_IMAGE.test(message) && !SERVER_FAULT.test(message);
}

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { Socket } from 'socket.io';

/**
 * Bọc route handler `async` để promise bị reject đi vào error handler của Express.
 * Express 4 không tự bắt: thiếu lớp bọc này, một lỗi trong handler async thành
 * unhandledRejection và làm sập cả tiến trình.
 */
export function asyncHandler<Req extends Request = Request>(
  fn: (req: Req, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    fn(req as Req, res, next).catch(next);
  };
}

/**
 * Đăng ký listener socket có try/catch. Lỗi ném trong listener socket.io là
 * uncaughtException (sập tiến trình), nên mọi handler nhận dữ liệu từ client
 * phải đi qua đây.
 */
export function onSafe(
  socket: Socket,
  event: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (...args: any[]) => void,
): void {
  socket.on(event, (...args: unknown[]) => {
    try {
      handler(...args);
    } catch (err) {
      console.error(`[socket] lỗi khi xử lý "${event}":`, err);
    }
  });
}

/** Lỗi do đầu vào của người dùng: error handler trả nguyên thông báo kèm mã 4xx. */
export class UserInputError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'UserInputError';
    this.status = status;
  }
}

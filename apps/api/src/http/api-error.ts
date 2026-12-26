import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { ZodType } from 'zod';

/** The body of every error the API answers with. */
export interface ApiErrorBody {
  /** For programs. Never changes, unlike `message`. */
  code: string;
  message: string;
  details?: unknown;
}

/** An error whose text is safe to send: never put input, or an inner error's message, in it. */
export class ApiError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly body: ApiErrorBody,
    readonly headers: Record<string, string> = {},
  ) {
    super(body.message, status);
  }
}

/** For work that only a few can have done at once. `what`: such as "reports". */
export const busy = (what: string, retryAfterSeconds: number) =>
  new ApiError(
    HttpStatus.SERVICE_UNAVAILABLE,
    { code: 'BUSY', message: `Too many ${what} at once. Try again in a moment` },
    { 'Retry-After': String(retryAfterSeconds) },
  );

const MAX_DETAILS = 20;

/** Checks input against `schema`. The error says which field is wrong and why, not its value. */
export function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new ApiError(HttpStatus.BAD_REQUEST, {
    code: 'INVALID_INPUT',
    message: 'The request is not valid',
    details: result.error.issues.slice(0, MAX_DETAILS).map((issue) => ({
      path: issue.path.join('.'),
      // Zod's own message for these repeats the names that were sent.
      message: issue.code === 'unrecognized_keys' ? 'Has an unknown field' : issue.message,
    })),
  });
}

/**
 * Gives every error the same shape. Other errors than `ApiError` say no more than their status,
 * because their messages can repeat the input.
 */
@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiErrorFilter.name);

  constructor(private readonly host: HttpAdapterHost) {}

  catch(error: unknown, context: ArgumentsHost): void {
    const status = statusOf(error);
    if (status === HttpStatus.INTERNAL_SERVER_ERROR) this.log(error);
    const { httpAdapter } = this.host;
    const response: unknown = context.switchToHttp().getResponse();
    if (httpAdapter.isHeadersSent(response)) {
      httpAdapter.end(response);
      return;
    }
    if (error instanceof ApiError) {
      for (const [name, value] of Object.entries(error.headers)) {
        httpAdapter.setHeader(response, name, value);
      }
    }
    const code = HttpStatus[status] ?? 'ERROR';
    const body: ApiErrorBody =
      error instanceof ApiError ? error.body : { code, message: asWords(code) };
    httpAdapter.reply(response, body, status);
  }

  /** Not the error object: a database error's details hold the whole row. */
  private log(error: unknown): void {
    if (error instanceof Error) this.logger.error(error.message, error.stack);
    else this.logger.error('Something other than an Error was thrown');
  }
}

/** The body parser's errors are no HttpExceptions, but carry a status. */
function statusOf(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  const { statusCode } = Object(error) as { statusCode?: unknown };
  const isClientError = typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500;
  return isClientError ? statusCode : HttpStatus.INTERNAL_SERVER_ERROR;
}

/** NOT_FOUND as "Not Found". */
const asWords = (code: string) =>
  code.toLowerCase().replace(/(^|_)(.)/g, (_, gap, letter) => (gap && ' ') + letter.toUpperCase());

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Logger as NestLogger, Module } from '@nestjs/common';
import { Logger, LoggerModule, type Params, PinoLogger } from 'nestjs-pino';
import { type Options, pinoHttp } from 'pino-http';
import { logLevel } from '../config.js';
import { redaction } from './redaction.js';

const REQUEST_ID = /^[\w-]{1,64}$/;

/** Without the query string. The order page token in a path is masked like any other text. */
const pathOf = (req: IncomingMessage & { originalUrl?: string }) =>
  (req.originalUrl ?? req.url ?? '').split('?', 1)[0]!;

/** The fields of a request's one line: no headers and no bodies. */
const requestFields = (req: IncomingMessage, res: ServerResponse, responseTime: number) => ({
  method: req.method,
  path: pathOf(req),
  status: res.statusCode,
  durationMs: responseTime,
});

function httpOptions(): Options {
  return {
    ...redaction,
    level: logLevel(),
    genReqId: (req, res) => {
      const sent = req.headers['x-request-id'];
      const id = typeof sent === 'string' && REQUEST_ID.test(sent) ? sent : randomUUID();
      res.setHeader('x-request-id', id);
      return id;
    },
    customAttributeKeys: { reqId: 'requestId' },
    // Lines carry the request ID only, not the whole request.
    quietReqLogger: true,
    quietResLogger: true,
    wrapSerializers: false,
    serializers: { ...redaction.serializers, req: () => undefined },
    customLogLevel: (req, res) => {
      if (res.statusCode >= 500) return 'error';
      return res.statusCode === 200 && pathOf(req) === '/health' ? 'silent' : 'info';
    },
    customSuccessObject: (req, res, { responseTime }) => requestFields(req, res, responseTime),
    customErrorObject: (req, res, _error, { responseTime }) =>
      requestFields(req, res, responseTime),
  };
}

/**
 * One line per request. Mount it with `app.use`, which puts it ahead of the body parser, so that a
 * request whose body is refused is logged too.
 */
export const requestLogging = () => pinoHttp(httpOptions());

/** `useExisting`: the request's logger comes from `requestLogging`, not from the module. */
const loggerParams = (): Params => ({ pinoHttp: httpOptions(), useExisting: true });

/** Pino for the API and the worker. `new Logger(Name)` writes through it. */
@Module({ imports: [LoggerModule.forRootAsync({ useFactory: () => loggerParams() })] })
export class LoggingModule {}

/**
 * Call it first in a process. Startup messages and errors nothing catches then come out as JSON
 * too, redacted.
 */
export function startLogging(): void {
  // Also reads LOG_LEVEL, so a wrong one stops the process here.
  const logger = new Logger(new PinoLogger(loggerParams()), {});
  // Used if startup fails, when Nest prints the buffered messages before the app exists.
  NestLogger.overrideLogger(logger);
  // Stdout is written synchronously, so nothing is left to flush on exit.
  process.on('uncaughtException', (error) => {
    logger.fatal(error, 'Process');
    process.exit(1);
  });
}

import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { limitBodies } from './http/body-limit.js';
import { requestLogging, startLogging } from './logging/logging.module.js';

startLogging();
const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
app.useLogger(app.get(Logger));
app.use(requestLogging());
// After the logging, so that a body it refuses is logged too.
limitBodies(app);
if (process.env.NODE_ENV !== 'production') {
  const { setUpDocs } = await import('./http/api-docs.js');
  setUpDocs(app);
}
app.enableShutdownHooks();
await app.listen(loadConfig().port);

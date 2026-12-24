import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { requestLogging, startLogging } from './logging/logging.module.js';

startLogging();
const app = await NestFactory.create(AppModule, { bufferLogs: true });
app.useLogger(app.get(Logger));
app.use(requestLogging());
app.enableShutdownHooks();
await app.listen(loadConfig().port);

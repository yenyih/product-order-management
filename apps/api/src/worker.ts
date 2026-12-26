import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger as PinoNestLogger } from 'nestjs-pino';
import { startLogging } from './logging/logging.module.js';
import { OutboxWorker } from './outbox/outbox-worker.js';
import { WorkerModule } from './worker.module.js';

// The container health check reads this file's age.
const HEARTBEAT_FILE = '/tmp/worker-heartbeat';

startLogging();
const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
app.useLogger(app.get(PinoNestLogger));
const beat = () => writeFileSync(HEARTBEAT_FILE, '');
beat();
// Refreshed by the relay, so a hung relay makes the container unhealthy.
app.get(OutboxWorker).start({ onRelayProgress: beat });

const shutdown = async () => {
  await app.close();
  new Logger('Worker').log('Stopped');
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

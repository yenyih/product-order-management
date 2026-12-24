import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { OutboxWorker } from './outbox/outbox-worker.js';
import { WorkerModule } from './worker.module.js';

// The container health check reads this file's age.
const HEARTBEAT_FILE = '/tmp/worker-heartbeat';
const HEARTBEAT_MS = 5000;

const app = await NestFactory.createApplicationContext(WorkerModule);
app.get(OutboxWorker).start();
const beat = () => writeFileSync(HEARTBEAT_FILE, '');
beat();
const heartbeat = setInterval(beat, HEARTBEAT_MS);

const shutdown = async () => {
  clearInterval(heartbeat);
  await app.close();
  new Logger('Worker').log('Stopped');
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

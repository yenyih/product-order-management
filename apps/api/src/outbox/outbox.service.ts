import { Injectable } from '@nestjs/common';
import type { Tx } from '../db/transaction.js';
import type { OutboxEventInput } from './events.js';

@Injectable()
export class OutboxService {
  /** Pass the transaction that makes the change, so both are saved or neither is. */
  async add(tx: Tx, events: OutboxEventInput[]): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "OutboxEvent" (type, "entityId")
      SELECT * FROM unnest(
        ${events.map((event) => event.type)}::text[],
        ${events.map((event) => event.entityId)}::text[]
      )`;
  }
}

import { createHash, createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { orderPageConfig } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';

/** What the database stores instead of the token. */
export const hashPageToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Links to the order pages. Whoever has one can install the order's eSIMs: never log it. */
@Injectable()
export class OrderPageLinks {
  private readonly page = orderPageConfig();

  constructor(private readonly db: PrismaService) {}

  /**
   * The order's page, which is the same every time. Only the hash of its token is saved, and the
   * page is found by it from then on.
   */
  async create(orderId: string): Promise<string> {
    const token = createHmac('sha256', this.page.secret).update(`v1:${orderId}`).digest('base64url');
    // Joins the caller's transaction, which may hold a lock on the order.
    await this.db.runInTransaction((tx) =>
      tx.order.update({
        where: { id: orderId },
        data: { accessTokenHash: hashPageToken(token) },
        select: { id: true },
      }),
    );
    return `${this.page.url}/${token}`;
  }
}

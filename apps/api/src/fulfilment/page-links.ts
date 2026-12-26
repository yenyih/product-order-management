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
   * The order's page, which is the same every time until `renew`. Only the hash of its token is
   * saved, and the page is found by it from then on.
   */
  async create(orderId: string): Promise<string> {
    return (await this.current(orderId)).url;
  }

  /** As `create`, with the version that a message has to be checked against once it is sent. */
  current(orderId: string): Promise<{ url: string; version: number }> {
    return this.save(orderId, 0);
  }

  /** Ends the link that the order has, and gives another one. The old one is then unknown. */
  async renew(orderId: string): Promise<string> {
    return (await this.save(orderId, 1)).url;
  }

  private save(orderId: string, rise: 0 | 1): Promise<{ url: string; version: number }> {
    // Joins the caller's transaction, which may hold a lock on the order.
    return this.db.runInTransaction(async (tx) => {
      // This locks the order, so that no one saves the hash of a version that has ended.
      const { pageLinkVersion: version } = await tx.order.update({
        where: { id: orderId },
        data: { pageLinkVersion: { increment: rise } },
        select: { pageLinkVersion: true },
      });
      const token = this.tokenOf(orderId, version);
      await tx.order.update({
        where: { id: orderId },
        data: { accessTokenHash: hashPageToken(token) },
        select: { id: true },
      });
      return { url: `${this.page.url}/${token}`, version };
    });
  }

  /** Orders from before there was a version have 0, and keep the token that they had. */
  private tokenOf(orderId: string, version: number): string {
    const about = version === 0 ? `v1:${orderId}` : `v1:${orderId}:${version}`;
    return createHmac('sha256', this.page.secret).update(about).digest('base64url');
  }
}

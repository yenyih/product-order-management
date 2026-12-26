import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../clock.js';
import { marketplaceConfig } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import type { IntegrationToken } from '../generated/prisma/client.js';
import { decryptToken, encryptToken } from '../token-encryption.js';
import { type Marketplace, MarketplaceError } from './channel-adapter.js';

export interface NewTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

/** The marketplace says that a refresh token is not, or no longer, good. */
export class RefreshTokenRefusedError extends MarketplaceError {
  override name = 'RefreshTokenRefusedError';
}

export interface TokenSource {
  marketplace: Marketplace;
  /** From the seller's authorisation, for when nothing is stored yet. */
  firstRefreshToken: string;
  /** Throws RefreshTokenRefusedError only for a clear refusal. */
  renew: (refreshToken: string) => Promise<NewTokens>;
}

interface AccessToken {
  value: string;
  expiresAt: Date;
}

/** A token is replaced this long before it expires. */
const EARLY_MS = 5 * 60_000;
/** Longer than one call can take, so that a live worker never loses its lease. */
const LEASE_MS = 60_000;
/** How long to wait for another worker's renewal: as long as its call may take, and a bit. */
const WAIT_MS = 12_000;
const WAIT_STEP_MS = 100;
const SAVE_TRIES = 3;

/**
 * The marketplaces' tokens, encrypted in one row each. A refresh token works once: whoever uses it
 * has to save what comes back, or the shop is locked out until the seller authorises us again. So
 * one worker renews at a time, under a lease on the row, while the others wait for its result.
 */
@Injectable()
export class MarketplaceTokens {
  private readonly logger = new Logger(MarketplaceTokens.name);
  private readonly key = marketplaceConfig().tokenKey;
  private readonly cached = new Map<Marketplace, AccessToken>();
  private readonly pending = new Map<Marketplace, Promise<AccessToken>>();
  /** Renewed tokens that the database didn't take. Kept until it does. */
  private readonly unsaved = new Map<Marketplace, () => Promise<void>>();

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
  ) {}

  /** A token that is still good. `refused` is one that the marketplace no longer takes. */
  async accessToken(source: TokenSource, refused?: string): Promise<string> {
    const { marketplace } = source;
    await this.unsaved.get(marketplace)?.();
    const cached = this.cached.get(marketplace);
    if (cached && isUsable(cached, refused)) return cached.value;
    let pending = this.pending.get(marketplace);
    if (pending) {
      const token = await pending;
      if (token.value !== refused) return token.value;
      pending = this.pending.get(marketplace);
    }
    if (!pending) {
      pending = this.obtain(source, refused, performance.now() + WAIT_MS).finally(() =>
        this.pending.delete(marketplace),
      );
      this.pending.set(marketplace, pending);
    }
    const token = await pending;
    this.cached.set(marketplace, token);
    return token.value;
  }

  private async obtain(
    source: TokenSource,
    refused: string | undefined,
    waitUntil: number,
  ): Promise<AccessToken> {
    const { marketplace } = source;
    const row = await this.load(source);
    const stored = { value: this.decrypt(source, row.accessTokenEncrypted), expiresAt: row.expiresAt };
    if (isUsable(stored, refused)) return stored;
    if (row.renewalError) throw needsAuthorisation(marketplace);

    if (await this.lease(row)) return this.renew(source, row);
    if (performance.now() >= waitUntil) {
      throw new MarketplaceError(`${marketplace} token`, 'another worker is still renewing it');
    }
    await sleep(WAIT_STEP_MS);
    return this.obtain(source, refused, waitUntil);
  }

  private async load(source: TokenSource): Promise<IntegrationToken> {
    const where = { source: source.marketplace };
    const row = await this.db.integrationToken.findUnique({ where });
    if (row) return row;
    // Expired from the start, so that the first use renews it like any other.
    await this.db.integrationToken.createMany({
      data: [
        {
          source: source.marketplace,
          accessTokenEncrypted: encryptToken('', this.key),
          refreshTokenEncrypted: encryptToken(source.firstRefreshToken, this.key),
          expiresAt: new Date(0),
        },
      ],
      skipDuplicates: true,
    });
    return this.db.integrationToken.findUniqueOrThrow({ where });
  }

  /** False if another worker is renewing, or already has. */
  private async lease(row: IntegrationToken): Promise<boolean> {
    const now = await this.clock.now(this.db);
    const { count } = await this.db.integrationToken.updateMany({
      where: {
        id: row.id,
        refreshTokenEncrypted: row.refreshTokenEncrypted,
        renewalError: null,
        OR: [{ renewingUntil: null }, { renewingUntil: { lt: now } }],
      },
      data: { renewingUntil: new Date(now.getTime() + LEASE_MS) },
    });
    if (count === 1 && row.renewingUntil) {
      this.logger.error(
        `An earlier renewal of the ${row.source} tokens never saved its result. Trying once more ` +
          'with the old refresh token, which may be used up',
      );
    }
    return count === 1;
  }

  private async renew(source: TokenSource, row: IntegrationToken): Promise<AccessToken> {
    const { marketplace } = source;
    // The same refresh token as was leased: nothing else may be touched.
    const where = { id: row.id, refreshTokenEncrypted: row.refreshTokenEncrypted };
    let tokens: NewTokens;
    try {
      tokens = await source.renew(this.decrypt(source, row.refreshTokenEncrypted ?? ''));
    } catch (error) {
      const isRefused = error instanceof RefreshTokenRefusedError;
      await this.db.integrationToken.updateMany({
        where,
        data: { renewingUntil: null, ...(isRefused && { renewalError: 'REFRESH_TOKEN_REFUSED' }) },
      });
      throw isRefused ? needsAuthorisation(marketplace) : error;
    }

    const expiresAt = new Date(Date.now() + tokens.expiresInSeconds * 1000);
    const data = {
      accessTokenEncrypted: encryptToken(tokens.accessToken, this.key),
      refreshTokenEncrypted: encryptToken(tokens.refreshToken, this.key),
      expiresAt,
      renewingUntil: null,
      // Another worker may have tried the old refresh token meanwhile, and been refused.
      renewalError: null,
    };
    const save = async () => {
      const { count } = await this.db.integrationToken.updateMany({ where, data });
      this.unsaved.delete(marketplace);
      if (count === 1) return;
      // Someone else has replaced or deleted the row, e.g. to authorise the shop again.
      this.logger.error(
        `The new ${marketplace} tokens were not saved: the stored ones have changed meanwhile. If ` +
          'the next renewal fails, the seller has to authorise the shop again',
      );
    };
    await this.keepTrying(save, 1).catch((error: unknown) => {
      this.unsaved.set(marketplace, () =>
        save().catch(() => this.logger.error(`The new ${marketplace} tokens are still not saved`)),
      );
      this.logger.error(
        `Could not save the new ${marketplace} tokens (${(error as Error).name}). If this process ` +
          'ends before it can, the seller has to authorise the shop again',
      );
    });
    return { value: tokens.accessToken, expiresAt };
  }

  private async keepTrying(save: () => Promise<void>, tryNo: number): Promise<void> {
    try {
      await save();
    } catch (error) {
      if (tryNo === SAVE_TRIES) throw error;
      await sleep(200 * tryNo);
      await this.keepTrying(save, tryNo + 1);
    }
  }

  private decrypt({ marketplace }: TokenSource, stored: string): string {
    try {
      return decryptToken(stored, this.key);
    } catch {
      // Not replaced by the first token, which is used up: the right key would still open these.
      throw new MarketplaceError(
        `${marketplace} token`,
        'the stored tokens cannot be read: is TOKEN_ENCRYPTION_KEY the one they were saved with?',
      );
    }
  }
}

const needsAuthorisation = (marketplace: Marketplace) =>
  new MarketplaceError(
    `${marketplace} token`,
    'the refresh token was refused: the seller has to authorise the shop again (see .env.example)',
  );

const isUsable = ({ value, expiresAt }: AccessToken, refused?: string) =>
  value !== refused && expiresAt.getTime() - EARLY_MS > Date.now();

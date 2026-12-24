import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { providerConfig } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';

export interface Token {
  accessToken: string;
  expiresAt: Date;
}

/** A token is replaced this long before it expires. */
const EARLY_MS = 5 * 60_000;

const CIPHER = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG = { authTagLength: 16 };

/**
 * The provider's access token: cached in memory, and stored encrypted so that restarts and other
 * processes can use it too.
 */
@Injectable()
export class TokenStore {
  private readonly logger = new Logger(TokenStore.name);
  private readonly key = providerConfig().tokenKey;
  private cached?: Token;
  private pending?: Promise<Token>;

  constructor(private readonly db: PrismaService) {}

  /**
   * Returns a token that is still good, calling `request` for a new one only when there is none.
   * Callers at the same time share that one call. `refused` is a token the provider no longer
   * takes.
   */
  async accessToken(request: () => Promise<Token>, refused?: string): Promise<string> {
    if (this.cached && isUsable(this.cached, refused)) return this.cached.accessToken;
    if (this.pending) {
      const token = await this.pending;
      if (token.accessToken !== refused) return token.accessToken;
    }
    this.pending ??= this.renew(request, refused).finally(() => (this.pending = undefined));
    return (await this.pending).accessToken;
  }

  private async renew(request: () => Promise<Token>, refused?: string): Promise<Token> {
    // Another process may have renewed it already.
    const stored = await this.load();
    if (stored && isUsable(stored, refused)) return (this.cached = stored);
    const token = await request();
    this.cached = token;
    await this.save(token);
    return token;
  }

  private async load(): Promise<Token | undefined> {
    const row = await this.db.integrationToken.findUnique({ where: { source: 'PROVIDER' } });
    if (!row) return undefined;
    try {
      return { accessToken: this.decrypt(row.accessTokenEncrypted), expiresAt: row.expiresAt };
    } catch {
      this.logger.warn('The stored provider token cannot be read: getting a new one');
      return undefined;
    }
  }

  /** A token that can't be stored still works, so this only warns. */
  private async save({ accessToken, expiresAt }: Token): Promise<void> {
    const data = { accessTokenEncrypted: this.encrypt(accessToken), expiresAt };
    try {
      await this.db.integrationToken.upsert({
        where: { source: 'PROVIDER' },
        create: { source: 'PROVIDER', ...data },
        update: data,
      });
    } catch (error) {
      this.logger.warn(`Could not store the provider token: ${(error as Error).name}`);
    }
  }

  private encrypt(text: string): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(CIPHER, this.key, nonce, TAG);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return [nonce, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64')).join('.');
  }

  private decrypt(stored: string): string {
    const [nonce, tag, encrypted] = stored.split('.').map((part) => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv(CIPHER, this.key, nonce!, TAG);
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(encrypted!), decipher.final()]).toString('utf8');
  }
}

const isUsable = ({ accessToken, expiresAt }: Token, refused?: string) =>
  accessToken !== refused && expiresAt.getTime() - EARLY_MS > Date.now();

import { Injectable } from '@nestjs/common';
import { mailUrl } from '../config.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export abstract class Mailer {
  /** Throws `MailError` if the mail may not have been taken. */
  abstract send(mail: Mail): Promise<void>;
}

/** Its message is a short code, such as "MAIL_HTTP_500": safe to log and to store. */
export class MailError extends Error {
  override name = 'MailError';
}

const TIMEOUT_MS = 10_000;

/** Posts each mail as JSON to `MAIL_URL`. */
@Injectable()
export class HttpMailer extends Mailer {
  private readonly url = mailUrl();

  async send({ to, subject, text }: Mail): Promise<void> {
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to, subject, text }),
        // Followed, a redirect can turn into a GET without the mail, and succeed.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await response.body?.cancel();
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      throw new MailError(isTimeout ? 'MAIL_TIMEOUT' : 'MAIL_UNREACHABLE');
    }
    if (!response.ok) throw new MailError(`MAIL_HTTP_${response.status}`);
  }
}

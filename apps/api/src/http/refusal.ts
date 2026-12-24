import { HttpStatus } from '@nestjs/common';
import { ApiError } from './api-error.js';

/** Why something isn't possible now, in words for staff. */
export interface Refusal {
  code: string;
  message: string;
}

/** Throws if there is a reason not to go on. */
export function check(refusal: Refusal | null): void {
  if (refusal) throw new ApiError(HttpStatus.CONFLICT, refusal);
}

export const notFound = (body: Refusal) => new ApiError(HttpStatus.NOT_FOUND, body);

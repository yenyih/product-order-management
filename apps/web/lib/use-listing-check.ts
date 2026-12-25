'use client';

import { checkListing } from './endpoints/listings.ts';
import { useCheck } from './use-check.ts';

type Body = Parameters<typeof checkListing>[0];
const ask = (question: string) => checkListing(JSON.parse(question) as Body);

/** What is in the way of publishing `body`. `basis`: the products on the screen. */
export const useListingCheck = (body: Body, basis: object) =>
  useCheck(JSON.stringify(body), basis, ask);

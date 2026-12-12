import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Compares the whole token, in time that does not depend on where they differ. */
export const sameToken = (expected: string, given: string | undefined): boolean => (
  Boolean(expected) && typeof given === 'string' && timingSafeEqual(digest(expected), digest(given))
);

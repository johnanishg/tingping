import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX_TIME = 2 ** 48 - 1;

function encode(value: bigint, length: number): string {
  let out = '';
  let rest = value;
  for (let i = 0; i < length; i += 1) {
    out = CROCKFORD[Number(rest & 31n)] + out;
    rest >>= 5n;
  }
  return out;
}

/**
 * Encodes a ULID from a millisecond timestamp and 10 random bytes
 * (PROTOCOL.md §9). Exposed for the contract vectors.
 */
export function encodeUlid(timeMs: number, random: Uint8Array): string {
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs > MAX_TIME) {
    throw new RangeError('ULID time must be an integer between 0 and 2^48 - 1');
  }
  if (random.length !== 10) {
    throw new RangeError('ULID randomness must be exactly 10 bytes');
  }
  const randomValue = BigInt(`0x${Buffer.from(random).toString('hex')}`);
  return encode(BigInt(timeMs), 10) + encode(randomValue, 16);
}

/** Generates a new ULID. */
export function ulid(timeMs: number = Date.now()): string {
  return encodeUlid(timeMs, randomBytes(10));
}

export function newMessageId(timeMs: number = Date.now()): string {
  return `msg_${ulid(timeMs)}`;
}

export function newEventId(timeMs: number = Date.now()): string {
  return `evt_${ulid(timeMs)}`;
}

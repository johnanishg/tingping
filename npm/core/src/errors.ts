import type { ErrorCode, ErrorEnvelope } from './types.js';

/**
 * An error that maps directly onto a protocol error response
 * (PROTOCOL.md §4.4).
 */
export class TingPingError extends Error {
  readonly status: number;
  readonly code: ErrorCode;

  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.name = 'TingPingError';
    this.status = status;
    this.code = code;
  }

  toEnvelope(): ErrorEnvelope {
    return { error: { code: this.code, message: this.message } };
  }
}

export function validationError(message: string): TingPingError {
  return new TingPingError(400, 'VALIDATION_ERROR', message);
}

export function isTingPingError(value: unknown): value is TingPingError {
  return value instanceof TingPingError;
}

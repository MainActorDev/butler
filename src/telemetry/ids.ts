/** Ids in the OpenTelemetry shapes: 32-hex trace ids, 16-hex span ids. */

import { createHash, randomBytes } from 'node:crypto';

export function newTraceId(): string { return randomBytes(16).toString('hex'); }
export function newSpanId(): string { return randomBytes(8).toString('hex'); }

/** A stable trace id for something that outlives one call (a workflow run resumed after a pause or a crash). */
export function traceIdFrom(seed: string): string { return createHash('sha256').update(seed).digest('hex').slice(0, 32); }

export function isTraceId(s: unknown): s is string { return typeof s === 'string' && /^[0-9a-f]{32}$/.test(s); }
export function isSpanId(s: unknown): s is string { return typeof s === 'string' && /^[0-9a-f]{16}$/.test(s); }

import TuyAPI from 'tuyapi';

/**
 * The slice of a tuyapi instance that FanLink uses. Keeping it narrow lets tests
 * substitute a fake. Nothing outside src/fanLink.ts and this file touches tuyapi.
 */
export interface TuyaClientLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
  connect(): Promise<unknown>;
  disconnect(): void;
  get(options: { schema: true }): Promise<unknown>;
  set(options: { multiple: true; data: Record<string, unknown> }): Promise<unknown>;
  /** The raw net.Socket tuyapi creates in connect(); undefined before that. */
  client?: { destroy(): void } | undefined;
}

export interface ClientTarget {
  ip: string;
  version: string;
}

export type ClientFactory = (target: ClientTarget) => TuyaClientLike;

/** Builds the factory that FanLink calls for every connection attempt. The key never leaves this closure. */
export function createTuyaClientFactory(id: string, key: string): ClientFactory {
  return (target) => new TuyAPI({
    id,
    key,
    ip: target.ip,
    version: target.version,
    issueGetOnConnect: false,
  }) as unknown as TuyaClientLike;
}

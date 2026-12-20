import { EventEmitter } from 'node:events';
import type { Sighting } from './discovery.js';
import type { ClientFactory, TuyaClientLike } from './tuyaClient.js';

export const CONNECT_DEADLINE_MS = 8000;
export const SILENCE_LIMIT_MS = 35000;
export const REFRESH_INTERVAL_MS = 60000;
export const WRITE_DEADLINE_MS = 8000;
export const COALESCE_MS = 50;
export const BACKOFF_BASE_MS = 2000;
export const BACKOFF_MAX_MS = 30000;
export const REAPPEAR_AFTER_MS = 20000;
export const REMINDER_INTERVAL_MS = 60 * 60 * 1000;
const KEY_HINT_FAILURES = 3;
const KEY_HINT_SIGHTING_AGE_MS = 30000;

export type DataPoints = Record<string, unknown>;

export interface LinkLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

export interface FanLinkOptions {
  id: string;
  name: string;
  /** Fallback address used only until the device is seen on the network. */
  configuredIp?: string;
  configuredVersion?: string;
  now: () => number;
  createClient: ClientFactory;
  lookup: (id: string) => Sighting | undefined;
  /**
   * Which device discovery last saw at an address. Used so a link never connects to an
   * address that now belongs to a different fan (addresses get reassigned while a fan is off).
   */
  ipOwner?: (ip: string) => string | undefined;
  log: LinkLogger;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Rejection used for any write that cannot be delivered because the fan is not connected. */
export class OfflineError extends Error {
  constructor(message = 'fan is offline') {
    super(message);
    this.name = 'OfflineError';
  }
}

type LinkState = 'disconnected' | 'connecting' | 'connected';

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

interface Batch {
  data: DataPoints;
  waiters: Waiter[];
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  if (typeof value === 'string') {
    return new Error(value);
  }
  try {
    return new Error(JSON.stringify(value));
  } catch {
    return new Error(String(value));
  }
}

function extractDps(payload: unknown): DataPoints | undefined {
  if (payload && typeof payload === 'object') {
    const dps = (payload as { dps?: unknown }).dps;
    if (dps && typeof dps === 'object' && !Array.isArray(dps)) {
      return dps as DataPoints;
    }
  }
  return undefined;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m ${s % 60}s`;
  }
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Owns the whole connection lifecycle to one fan. Level-triggered: tick() looks at the
 * current state and the clock and decides what to do; no attempt ever depends on a
 * previously scheduled timer. The only timer used is the 50 ms write coalescing delay,
 * and tick() also flushes writes that are due, so even that cannot get stuck.
 *
 * Events: 'online', 'offline', 'state' (snapshot)
 */
export class FanLink extends EventEmitter {
  private readonly opts: FanLinkOptions;
  private state: LinkState = 'disconnected';
  private generation = 0;
  private client: TuyaClientLike | undefined;
  private snapshotData: DataPoints = {};

  private nextAttemptAt = 0;
  private failures = 0;
  private attemptStartedAt = 0;
  private attemptIp: string | undefined;
  private attemptVersion = '3.3';
  private tcpConnected = false;
  private lastActivityAt = 0;
  private lastFullStateAt = 0;
  private refreshStartedAt: number | undefined;
  private lastSeenAt: number | undefined;
  private lastError = '';

  private connectedAt = 0;
  private lastOnlineIp: string | undefined;
  private failureLogged = false;
  private lastReminderAt = 0;
  private offlineSince: number | undefined;
  private stateReadFailures = 0;
  private keyHintLogged = false;

  private pending: DataPoints = {};
  private pendingWaiters: Waiter[] = [];
  private pendingSince: number | undefined;
  private flushTimer: unknown;
  private inflight: Batch | undefined;
  private inflightStartedAt = 0;

  private stateUpdates = 0;
  private connectCount = 0;

  constructor(options: FanLinkOptions) {
    super();
    this.opts = options;
    // Never let an 'error' emit with no listener crash the process.
    this.on('error', () => undefined);
  }

  get name(): string {
    return this.opts.name;
  }

  get online(): boolean {
    return this.state === 'connected';
  }

  get snapshot(): Readonly<DataPoints> {
    return this.snapshotData;
  }

  get ip(): string | undefined {
    return this.online ? this.attemptIp : this.lastOnlineIp;
  }

  get version(): string {
    return this.attemptVersion;
  }

  get stats(): { stateUpdates: number; reconnects: number } {
    return { stateUpdates: this.stateUpdates, reconnects: Math.max(0, this.connectCount - 1) };
  }

  /** Called by the platform on every tick (about once a second). */
  tick(): void {
    try {
      this.reconcile();
    } catch (err) {
      this.opts.log.debug(`${this.opts.name}: tick error: ${toError(err).message}`);
      try {
        this.fail(`internal error: ${toError(err).message}`);
      } catch {
        // keep the loop alive no matter what
      }
    }
  }

  /** Called by the platform when discovery has just seen this device. */
  onSighting(): void {
    const t = this.opts.now();
    const previous = this.lastSeenAt;
    this.lastSeenAt = t;
    const sighting = this.opts.lookup(this.opts.id);
    if (!sighting) {
      return;
    }
    const wasAbsent = previous === undefined || t - previous > REAPPEAR_AFTER_MS;
    const ipChanged = this.attemptIp !== undefined && sighting.ip !== this.attemptIp;
    if (this.state === 'disconnected') {
      if (wasAbsent || ipChanged || this.attemptIp === undefined) {
        this.failures = 0;
        this.nextAttemptAt = 0;
      }
    } else if (this.state === 'connecting' && ipChanged) {
      // The attempt in progress is aimed at a stale address; abandon it without penalty.
      this.teardown();
      this.state = 'disconnected';
      this.failures = 0;
      this.nextAttemptAt = 0;
    }
  }

  /**
   * Writes data points. Rejects at once if the fan is not connected. Writes arriving
   * within about 50 ms are merged into one message.
   */
  set(dps: DataPoints): Promise<void> {
    if (this.state !== 'connected') {
      return Promise.reject(new OfflineError());
    }
    return new Promise<void>((resolve, reject) => {
      Object.assign(this.pending, dps);
      this.pendingWaiters.push({ resolve, reject });
      if (this.pendingSince === undefined) {
        this.pendingSince = this.opts.now();
      }
      if (!this.inflight && this.refreshStartedAt === undefined && this.flushTimer === undefined) {
        const setTimer = this.opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
        this.flushTimer = setTimer(() => {
          this.flushTimer = undefined;
          this.flush();
        }, COALESCE_MS);
      }
    });
  }

  /** Stops everything for good (shutdown). Rejects outstanding writes. */
  destroy(): void {
    this.generation++;
    this.teardown();
    this.state = 'disconnected';
    this.nextAttemptAt = Number.POSITIVE_INFINITY;
  }

  // ---------------------------------------------------------------- reconcile

  private reconcile(): void {
    const t = this.opts.now();
    switch (this.state) {
    case 'disconnected':
      if (t >= this.nextAttemptAt) {
        this.startConnect(t);
      }
      break;
    case 'connecting':
      if (t - this.attemptStartedAt > CONNECT_DEADLINE_MS) {
        if (this.tcpConnected) {
          this.stateReadFailures++;
        }
        this.fail(this.tcpConnected ? 'no state received from the fan before the deadline' : 'connection attempt timed out');
      }
      break;
    case 'connected':
      if (t - this.lastActivityAt > SILENCE_LIMIT_MS) {
        this.fail(`nothing heard from the fan for ${Math.round((t - this.lastActivityAt) / 1000)}s`);
      } else if (this.inflight && t - this.inflightStartedAt > WRITE_DEADLINE_MS) {
        this.failWrite(new Error('write timed out'));
      } else if (this.refreshStartedAt !== undefined && t - this.refreshStartedAt > WRITE_DEADLINE_MS) {
        this.fail('state refresh timed out');
      } else {
        if (!this.inflight && this.refreshStartedAt === undefined) {
          if (this.pendingSince !== undefined && t - this.pendingSince >= COALESCE_MS) {
            this.flush();
          } else if (t - this.lastFullStateAt >= REFRESH_INTERVAL_MS) {
            this.startRefresh(t);
          }
        }
      }
      break;
    }
  }

  private resolveTarget(): { ip: string; version: string } | undefined {
    const sighting = this.opts.lookup(this.opts.id);
    const ip = sighting?.ip ?? this.opts.configuredIp;
    if (!ip) {
      return undefined;
    }
    const owner = this.opts.ipOwner?.(ip);
    if (owner !== undefined && owner !== this.opts.id) {
      // That address now belongs to another device. Wait until this fan announces itself.
      return undefined;
    }
    return { ip, version: sighting?.version ?? this.opts.configuredVersion ?? '3.3' };
  }

  private startConnect(t: number): void {
    const target = this.resolveTarget();
    if (!target) {
      return;
    }
    const gen = ++this.generation;
    this.state = 'connecting';
    this.attemptStartedAt = t;
    this.attemptIp = target.ip;
    this.attemptVersion = target.version;
    this.tcpConnected = false;
    this.lastError = '';
    this.opts.log.debug(`${this.opts.name}: connecting to ${target.ip} (protocol ${target.version})`);

    let client: TuyaClientLike;
    try {
      client = this.opts.createClient(target);
    } catch (err) {
      this.fail(`could not create client: ${toError(err).message}`);
      return;
    }
    this.client = client;

    // Listeners first, before anything else can emit.
    client.on('error', (payload: unknown) => {
      if (gen !== this.generation) {
        return;
      }
      this.lastError = toError(payload).message;
      this.opts.log.debug(`${this.opts.name}: client error: ${this.lastError}`);
    });
    client.on('disconnected', () => {
      if (gen === this.generation) {
        this.fail('connection closed');
      }
    });
    client.on('heartbeat', () => {
      if (gen === this.generation) {
        this.lastActivityAt = this.opts.now();
      }
    });
    const onData = (payload: unknown) => {
      if (gen !== this.generation) {
        return;
      }
      this.lastActivityAt = this.opts.now();
      const dps = extractDps(payload);
      if (dps) {
        this.merge(dps);
      }
    };
    client.on('data', onData);
    client.on('dp-refresh', onData);

    this.lastActivityAt = t;
    let connecting: Promise<unknown>;
    try {
      connecting = client.connect();
    } catch (err) {
      this.fail(`connect failed: ${toError(err).message}`);
      return;
    }
    connecting
      .then(() => {
        if (gen !== this.generation) {
          return undefined;
        }
        this.tcpConnected = true;
        return client.get({ schema: true });
      })
      .then((result) => {
        if (gen !== this.generation || result === undefined) {
          return;
        }
        const dps = extractDps(result);
        if (!dps) {
          this.stateReadFailures++;
          this.fail(`unexpected reply to state request: ${typeof result === 'string' ? result : 'no data points'}`);
          return;
        }
        this.becomeOnline(dps);
      })
      .catch((err: unknown) => {
        if (gen !== this.generation) {
          return;
        }
        if (this.tcpConnected) {
          this.stateReadFailures++;
        }
        this.fail(toError(err).message);
      });
  }

  private becomeOnline(dps: DataPoints): void {
    const t = this.opts.now();
    this.state = 'connected';
    this.connectedAt = t;
    this.lastActivityAt = t;
    this.lastFullStateAt = t;
    this.failures = 0;
    this.stateReadFailures = 0;
    this.failureLogged = false;
    this.offlineSince = undefined;
    this.connectCount++;
    this.snapshotData = { ...dps };
    this.stateUpdates++;
    const ip = this.attemptIp ?? 'unknown address';
    const changed = this.lastOnlineIp !== undefined && this.lastOnlineIp !== ip
      ? ` (address changed from ${this.lastOnlineIp} to ${ip})`
      : '';
    this.lastOnlineIp = ip;
    this.opts.log.info(`${this.opts.name}: online at ${ip}${changed}`);
    this.safeEmit('online');
    this.safeEmit('state', { ...this.snapshotData });
  }

  private merge(dps: DataPoints): void {
    Object.assign(this.snapshotData, dps);
    this.stateUpdates++;
    if (this.state === 'connected') {
      this.safeEmit('state', { ...this.snapshotData });
    }
  }

  private startRefresh(t: number): void {
    const client = this.client;
    if (!client) {
      return;
    }
    const gen = this.generation;
    this.refreshStartedAt = t;
    let request: Promise<unknown>;
    try {
      request = client.get({ schema: true });
    } catch (err) {
      this.fail(`state refresh failed: ${toError(err).message}`);
      return;
    }
    request.then((result) => {
      if (gen !== this.generation) {
        return;
      }
      const dps = extractDps(result);
      if (!dps) {
        this.fail('state refresh returned no data points');
        return;
      }
      this.refreshStartedAt = undefined;
      this.lastFullStateAt = this.opts.now();
      this.lastActivityAt = this.lastFullStateAt;
      this.merge(dps);
      if (this.pendingSince !== undefined) {
        this.flush();
      }
    }, (err: unknown) => {
      if (gen === this.generation) {
        this.fail(`state refresh failed: ${toError(err).message}`);
      }
    });
  }

  // ------------------------------------------------------------------- writes

  private flush(): void {
    if (this.state !== 'connected' || this.inflight || this.refreshStartedAt !== undefined || this.pendingSince === undefined) {
      return;
    }
    const client = this.client;
    if (!client) {
      return;
    }
    const clearTimer = this.opts.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    if (this.flushTimer !== undefined) {
      clearTimer(this.flushTimer);
      this.flushTimer = undefined;
    }
    const batch: Batch = { data: this.pending, waiters: this.pendingWaiters };
    this.pending = {};
    this.pendingWaiters = [];
    this.pendingSince = undefined;
    this.inflight = batch;
    this.inflightStartedAt = this.opts.now();
    const gen = this.generation;

    this.opts.log.debug(`${this.opts.name}: writing ${JSON.stringify(batch.data)}`);
    let request: Promise<unknown>;
    try {
      request = client.set({ multiple: true, data: batch.data });
    } catch (err) {
      this.failWrite(toError(err));
      return;
    }
    request.then(() => {
      if (gen !== this.generation || this.inflight !== batch) {
        return;
      }
      this.inflight = undefined;
      this.lastActivityAt = this.opts.now();
      this.opts.log.debug(`${this.opts.name}: write acknowledged after ${this.lastActivityAt - this.inflightStartedAt}ms`);
      this.merge(batch.data);
      for (const w of batch.waiters) {
        w.resolve();
      }
      if (this.pendingSince !== undefined) {
        this.flush();
      }
    }, (err: unknown) => {
      if (gen === this.generation && this.inflight === batch) {
        this.failWrite(toError(err));
      }
    });
  }

  private failWrite(err: Error): void {
    const batch = this.inflight;
    this.inflight = undefined;
    batch?.waiters.forEach((w) => w.reject(err));
    this.fail(`write failed: ${err.message}`);
  }

  // ----------------------------------------------------------------- failures

  /** Tears the connection down and schedules the next attempt. Safe to call in any state. */
  private fail(reason: string): void {
    const t = this.opts.now();
    const wasOnline = this.state === 'connected';
    const redundant = !this.lastError || reason.includes(this.lastError) || this.lastError.includes(reason);
    const detail = redundant ? reason : `${reason} (${this.lastError})`;
    this.teardown();
    this.state = 'disconnected';
    this.failures++;
    this.nextAttemptAt = t + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));

    if (wasOnline) {
      this.offlineSince = t;
      this.failureLogged = true;
      this.lastReminderAt = t;
      this.opts.log.info(`${this.opts.name}: went offline after being up for ${formatDuration(t - this.connectedAt)}: ${detail}`);
      this.safeEmit('offline');
    } else {
      this.offlineSince ??= t;
      this.noteOfflineAttempt(t, detail);
    }
  }

  private noteOfflineAttempt(t: number, detail: string): void {
    const message = `${this.opts.name}: cannot reach fan at ${this.attemptIp ?? 'unknown address'}: ${detail}`;
    if (!this.failureLogged) {
      this.failureLogged = true;
      this.lastReminderAt = t;
      this.opts.log.info(`${message} (will keep retrying)`);
    } else if (t - this.lastReminderAt >= REMINDER_INTERVAL_MS) {
      this.lastReminderAt = t;
      this.opts.log.info(`${this.opts.name}: still offline after ${formatDuration(t - (this.offlineSince ?? t))}: ${detail}`);
    } else {
      this.opts.log.debug(`${message} (attempt ${this.failures})`);
    }

    const sighting = this.opts.lookup(this.opts.id);
    if (!this.keyHintLogged && this.stateReadFailures >= KEY_HINT_FAILURES && sighting && t - sighting.lastSeen < KEY_HINT_SIGHTING_AGE_MS) {
      this.keyHintLogged = true;
      this.opts.log.warn(
        `${this.opts.name}: the fan is on the network and accepts connections, but its state cannot be read. ` +
        'The local key may have changed; was this fan re-paired in the Tuya app?');
    }
  }

  /** Releases the current client and rejects every waiting write. Never reuses the client. */
  private teardown(): void {
    this.generation++;
    const clearTimer = this.opts.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    if (this.flushTimer !== undefined) {
      clearTimer(this.flushTimer);
      this.flushTimer = undefined;
    }
    const waiters = [...(this.inflight?.waiters ?? []), ...this.pendingWaiters];
    this.inflight = undefined;
    this.pending = {};
    this.pendingWaiters = [];
    this.pendingSince = undefined;
    this.refreshStartedAt = undefined;
    const offline = new OfflineError('connection to the fan was lost');
    waiters.forEach((w) => w.reject(offline));

    const client = this.client;
    this.client = undefined;
    if (!client) {
      return;
    }
    try {
      client.removeAllListeners();
      client.on('error', () => undefined);
    } catch {
      // ignore
    }
    try {
      // tuyapi's internal retry (pRetry inside get/set) may call connect() again on a dead
      // instance; make that impossible so it cannot open a stray socket.
      client.connect = () => Promise.reject(new Error('client torn down'));
    } catch {
      // ignore
    }
    try {
      client.disconnect();
    } catch {
      // ignore
    }
    try {
      // disconnect() does nothing unless tuyapi thinks it is connected, so a hung connect
      // attempt must have its raw socket destroyed directly.
      client.client?.destroy();
    } catch {
      // ignore
    }
  }

  private safeEmit(event: string, ...args: unknown[]): void {
    try {
      this.emit(event, ...args);
    } catch (err) {
      this.opts.log.debug(`${this.opts.name}: listener for '${event}' threw: ${toError(err).message}`);
    }
  }
}

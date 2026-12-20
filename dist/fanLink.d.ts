import { EventEmitter } from 'node:events';
import type { Sighting } from './discovery.js';
import type { ClientFactory } from './tuyaClient.js';
export declare const CONNECT_DEADLINE_MS = 8000;
export declare const SILENCE_LIMIT_MS = 35000;
export declare const REFRESH_INTERVAL_MS = 60000;
export declare const WRITE_DEADLINE_MS = 8000;
export declare const COALESCE_MS = 50;
export declare const BACKOFF_BASE_MS = 2000;
export declare const BACKOFF_MAX_MS = 30000;
export declare const REAPPEAR_AFTER_MS = 20000;
export declare const REMINDER_INTERVAL_MS: number;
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
export declare class OfflineError extends Error {
    constructor(message?: string);
}
/**
 * Owns the whole connection lifecycle to one fan. Level-triggered: tick() looks at the
 * current state and the clock and decides what to do; no attempt ever depends on a
 * previously scheduled timer. The only timer used is the 50 ms write coalescing delay,
 * and tick() also flushes writes that are due, so even that cannot get stuck.
 *
 * Events: 'online', 'offline', 'state' (snapshot)
 */
export declare class FanLink extends EventEmitter {
    private readonly opts;
    private state;
    private generation;
    private client;
    private snapshotData;
    private nextAttemptAt;
    private failures;
    private attemptStartedAt;
    private attemptIp;
    private attemptVersion;
    private tcpConnected;
    private lastActivityAt;
    private lastFullStateAt;
    private refreshStartedAt;
    private lastSeenAt;
    private lastError;
    private connectedAt;
    private lastOnlineIp;
    private failureLogged;
    private lastReminderAt;
    private offlineSince;
    private stateReadFailures;
    private keyHintLogged;
    private pending;
    private pendingWaiters;
    private pendingSince;
    private flushTimer;
    private inflight;
    private inflightStartedAt;
    private stateUpdates;
    private connectCount;
    constructor(options: FanLinkOptions);
    get name(): string;
    get online(): boolean;
    get snapshot(): Readonly<DataPoints>;
    get ip(): string | undefined;
    get version(): string;
    get stats(): {
        stateUpdates: number;
        reconnects: number;
    };
    /** Called by the platform on every tick (about once a second). */
    tick(): void;
    /** Called by the platform when discovery has just seen this device. */
    onSighting(): void;
    /**
     * Writes data points. Rejects at once if the fan is not connected. Writes arriving
     * within about 50 ms are merged into one message.
     */
    set(dps: DataPoints): Promise<void>;
    /** Stops everything for good (shutdown). Rejects outstanding writes. */
    destroy(): void;
    private reconcile;
    private resolveTarget;
    private startConnect;
    private becomeOnline;
    private merge;
    private startRefresh;
    private flush;
    private failWrite;
    /** Tears the connection down and schedules the next attempt. Safe to call in any state. */
    private fail;
    private noteOfflineAttempt;
    /** Releases the current client and rejects every waiting write. Never reuses the client. */
    private teardown;
    private safeEmit;
}

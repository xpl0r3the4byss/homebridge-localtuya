import { EventEmitter } from 'node:events';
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
/** Rejection used for any write that cannot be delivered because the fan is not connected. */
export class OfflineError extends Error {
    constructor(message = 'fan is offline') {
        super(message);
        this.name = 'OfflineError';
    }
}
function toError(value) {
    if (value instanceof Error) {
        return value;
    }
    if (typeof value === 'string') {
        return new Error(value);
    }
    try {
        return new Error(JSON.stringify(value));
    }
    catch {
        return new Error(String(value));
    }
}
function extractDps(payload) {
    if (payload && typeof payload === 'object') {
        const dps = payload.dps;
        if (dps && typeof dps === 'object' && !Array.isArray(dps)) {
            return dps;
        }
    }
    return undefined;
}
function formatDuration(ms) {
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
    opts;
    state = 'disconnected';
    generation = 0;
    client;
    snapshotData = {};
    nextAttemptAt = 0;
    failures = 0;
    attemptStartedAt = 0;
    attemptIp;
    attemptVersion = '3.3';
    tcpConnected = false;
    lastActivityAt = 0;
    lastFullStateAt = 0;
    refreshStartedAt;
    lastSeenAt;
    lastError = '';
    connectedAt = 0;
    lastOnlineIp;
    failureLogged = false;
    lastReminderAt = 0;
    offlineSince;
    stateReadFailures = 0;
    keyHintLogged = false;
    pending = {};
    pendingWaiters = [];
    pendingSince;
    flushTimer;
    inflight;
    inflightStartedAt = 0;
    stateUpdates = 0;
    connectCount = 0;
    constructor(options) {
        super();
        this.opts = options;
        // Never let an 'error' emit with no listener crash the process.
        this.on('error', () => undefined);
    }
    get name() {
        return this.opts.name;
    }
    get online() {
        return this.state === 'connected';
    }
    get snapshot() {
        return this.snapshotData;
    }
    get ip() {
        return this.online ? this.attemptIp : this.lastOnlineIp;
    }
    get version() {
        return this.attemptVersion;
    }
    get stats() {
        return { stateUpdates: this.stateUpdates, reconnects: Math.max(0, this.connectCount - 1) };
    }
    /** Called by the platform on every tick (about once a second). */
    tick() {
        try {
            this.reconcile();
        }
        catch (err) {
            this.opts.log.debug(`${this.opts.name}: tick error: ${toError(err).message}`);
            try {
                this.fail(`internal error: ${toError(err).message}`);
            }
            catch {
                // keep the loop alive no matter what
            }
        }
    }
    /** Called by the platform when discovery has just seen this device. */
    onSighting() {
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
        }
        else if (this.state === 'connecting' && ipChanged) {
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
    set(dps) {
        if (this.state !== 'connected') {
            return Promise.reject(new OfflineError());
        }
        return new Promise((resolve, reject) => {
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
    destroy() {
        this.generation++;
        this.teardown();
        this.state = 'disconnected';
        this.nextAttemptAt = Number.POSITIVE_INFINITY;
    }
    // ---------------------------------------------------------------- reconcile
    reconcile() {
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
                }
                else if (this.inflight && t - this.inflightStartedAt > WRITE_DEADLINE_MS) {
                    this.failWrite(new Error('write timed out'));
                }
                else if (this.refreshStartedAt !== undefined && t - this.refreshStartedAt > WRITE_DEADLINE_MS) {
                    this.fail('state refresh timed out');
                }
                else {
                    if (!this.inflight && this.refreshStartedAt === undefined) {
                        if (this.pendingSince !== undefined && t - this.pendingSince >= COALESCE_MS) {
                            this.flush();
                        }
                        else if (t - this.lastFullStateAt >= REFRESH_INTERVAL_MS) {
                            this.startRefresh(t);
                        }
                    }
                }
                break;
        }
    }
    resolveTarget() {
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
    startConnect(t) {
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
        let client;
        try {
            client = this.opts.createClient(target);
        }
        catch (err) {
            this.fail(`could not create client: ${toError(err).message}`);
            return;
        }
        this.client = client;
        // Listeners first, before anything else can emit.
        client.on('error', (payload) => {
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
        const onData = (payload) => {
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
        let connecting;
        try {
            connecting = client.connect();
        }
        catch (err) {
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
            .catch((err) => {
            if (gen !== this.generation) {
                return;
            }
            if (this.tcpConnected) {
                this.stateReadFailures++;
            }
            this.fail(toError(err).message);
        });
    }
    becomeOnline(dps) {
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
    merge(dps) {
        Object.assign(this.snapshotData, dps);
        this.stateUpdates++;
        if (this.state === 'connected') {
            this.safeEmit('state', { ...this.snapshotData });
        }
    }
    startRefresh(t) {
        const client = this.client;
        if (!client) {
            return;
        }
        const gen = this.generation;
        this.refreshStartedAt = t;
        let request;
        try {
            request = client.get({ schema: true });
        }
        catch (err) {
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
        }, (err) => {
            if (gen === this.generation) {
                this.fail(`state refresh failed: ${toError(err).message}`);
            }
        });
    }
    // ------------------------------------------------------------------- writes
    flush() {
        if (this.state !== 'connected' || this.inflight || this.refreshStartedAt !== undefined || this.pendingSince === undefined) {
            return;
        }
        const client = this.client;
        if (!client) {
            return;
        }
        const clearTimer = this.opts.clearTimer ?? ((h) => clearTimeout(h));
        if (this.flushTimer !== undefined) {
            clearTimer(this.flushTimer);
            this.flushTimer = undefined;
        }
        const batch = { data: this.pending, waiters: this.pendingWaiters };
        this.pending = {};
        this.pendingWaiters = [];
        this.pendingSince = undefined;
        this.inflight = batch;
        this.inflightStartedAt = this.opts.now();
        const gen = this.generation;
        this.opts.log.debug(`${this.opts.name}: writing ${JSON.stringify(batch.data)}`);
        let request;
        try {
            request = client.set({ multiple: true, data: batch.data });
        }
        catch (err) {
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
        }, (err) => {
            if (gen === this.generation && this.inflight === batch) {
                this.failWrite(toError(err));
            }
        });
    }
    failWrite(err) {
        const batch = this.inflight;
        this.inflight = undefined;
        batch?.waiters.forEach((w) => w.reject(err));
        this.fail(`write failed: ${err.message}`);
    }
    // ----------------------------------------------------------------- failures
    /** Tears the connection down and schedules the next attempt. Safe to call in any state. */
    fail(reason) {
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
        }
        else {
            this.offlineSince ??= t;
            this.noteOfflineAttempt(t, detail);
        }
    }
    noteOfflineAttempt(t, detail) {
        const message = `${this.opts.name}: cannot reach fan at ${this.attemptIp ?? 'unknown address'}: ${detail}`;
        if (!this.failureLogged) {
            this.failureLogged = true;
            this.lastReminderAt = t;
            this.opts.log.info(`${message} (will keep retrying)`);
        }
        else if (t - this.lastReminderAt >= REMINDER_INTERVAL_MS) {
            this.lastReminderAt = t;
            this.opts.log.info(`${this.opts.name}: still offline after ${formatDuration(t - (this.offlineSince ?? t))}: ${detail}`);
        }
        else {
            this.opts.log.debug(`${message} (attempt ${this.failures})`);
        }
        const sighting = this.opts.lookup(this.opts.id);
        if (!this.keyHintLogged && this.stateReadFailures >= KEY_HINT_FAILURES && sighting && t - sighting.lastSeen < KEY_HINT_SIGHTING_AGE_MS) {
            this.keyHintLogged = true;
            this.opts.log.warn(`${this.opts.name}: the fan is on the network and accepts connections, but its state cannot be read. ` +
                'The local key may have changed; was this fan re-paired in the Tuya app?');
        }
    }
    /** Releases the current client and rejects every waiting write. Never reuses the client. */
    teardown() {
        this.generation++;
        const clearTimer = this.opts.clearTimer ?? ((h) => clearTimeout(h));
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
        }
        catch {
            // ignore
        }
        try {
            // tuyapi's internal retry (pRetry inside get/set) may call connect() again on a dead
            // instance; make that impossible so it cannot open a stray socket.
            client.connect = () => Promise.reject(new Error('client torn down'));
        }
        catch {
            // ignore
        }
        try {
            client.disconnect();
        }
        catch {
            // ignore
        }
        try {
            // disconnect() does nothing unless tuyapi thinks it is connected, so a hung connect
            // attempt must have its raw socket destroyed directly.
            client.client?.destroy();
        }
        catch {
            // ignore
        }
    }
    safeEmit(event, ...args) {
        try {
            this.emit(event, ...args);
        }
        catch (err) {
            this.opts.log.debug(`${this.opts.name}: listener for '${event}' threw: ${toError(err).message}`);
        }
    }
}
//# sourceMappingURL=fanLink.js.map
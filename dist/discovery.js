import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
/** Well-known key Tuya devices use for their encrypted UDP announcements (protocol 3.3 and later). */
const UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
function decryptEcb(buf) {
    try {
        const decipher = crypto.createDecipheriv('aes-128-ecb', UDP_KEY, null);
        return Buffer.concat([decipher.update(buf), decipher.final()]).toString('utf8');
    }
    catch {
        return null;
    }
}
/**
 * Protocol 3.5 frame (UNVERIFIED against real hardware):
 * 00006699 | unknown(2) | seq(4) | cmd(4) | len(4) | iv(12) | ciphertext | tag(16) | 00009966
 */
function decryptGcm(msg) {
    try {
        const header = msg.subarray(4, 18);
        const iv = msg.subarray(18, 30);
        const tag = msg.subarray(msg.length - 20, msg.length - 4);
        const ciphertext = msg.subarray(30, msg.length - 20);
        const decipher = crypto.createDecipheriv('aes-128-gcm', UDP_KEY, iv);
        decipher.setAuthTag(tag);
        decipher.setAAD(header);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    }
    catch {
        return null;
    }
}
/**
 * Turns one UDP datagram into an announcement. Never throws; returns null for anything
 * that is not a decodable announcement. The returned ip is the one inside the payload;
 * callers should prefer the packet's source address.
 */
export function parseAnnouncement(msg, port) {
    try {
        if (!Buffer.isBuffer(msg) || msg.length < 28) {
            return null;
        }
        const prefix = msg.subarray(0, 4).toString('hex');
        let text = null;
        if (prefix === '000055aa') {
            const body = msg.subarray(20, msg.length - 8);
            text = port === 6666 ? body.toString('utf8') : decryptEcb(body);
            if (text === null || !/\{.*\}/s.test(text)) {
                // Be forgiving if a device uses the other port's convention.
                const alt = port === 6666 ? decryptEcb(body) : body.toString('utf8');
                if (alt !== null && /\{.*\}/s.test(alt)) {
                    text = alt;
                }
            }
        }
        else if (prefix === '00006699') {
            text = decryptGcm(msg);
        }
        if (!text) {
            return null;
        }
        const match = text.match(/\{.*\}/s);
        if (!match) {
            return null;
        }
        const json = JSON.parse(match[0]);
        if (!json || typeof json !== 'object') {
            return null;
        }
        const { gwId, ip, version } = json;
        if (typeof gwId !== 'string' || gwId.length === 0 || typeof ip !== 'string') {
            return null;
        }
        return { id: gwId, ip, version: typeof version === 'string' && version ? version : String(version ?? '3.3') };
    }
    catch {
        return null;
    }
}
/**
 * One shared listener for Tuya LAN announcements. Keeps a live map of device ID to
 * address and protocol version. Heals itself: any socket error or unrequested close
 * leads to a rebind a few seconds later, forever. Never throws or emits 'error'.
 *
 * Events: 'seen' (id: string)
 */
export class Discovery extends EventEmitter {
    sightings = new Map();
    sockets = new Map();
    retryTimers = new Map();
    ports;
    retryMs;
    now;
    createSocket;
    log;
    running = false;
    constructor(options) {
        super();
        this.log = options.log;
        this.now = options.now ?? Date.now;
        this.ports = options.ports ?? [6666, 6667];
        this.retryMs = options.retryMs ?? 5000;
        this.createSocket = options.createSocket ?? (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }));
        // A stray 'error' emit must never crash the process, whatever a caller does.
        this.on('error', () => undefined);
    }
    start() {
        if (this.running) {
            return;
        }
        this.running = true;
        for (const port of this.ports) {
            this.bind(port);
        }
    }
    stop() {
        this.running = false;
        for (const timer of this.retryTimers.values()) {
            clearTimeout(timer);
        }
        this.retryTimers.clear();
        for (const port of [...this.sockets.keys()]) {
            this.closeSocket(port);
        }
    }
    lookup(id) {
        return this.sightings.get(id);
    }
    /** The device most recently seen announcing from this address, if any. */
    ownerOf(ip) {
        let owner;
        let latest = -Infinity;
        for (const [id, sighting] of this.sightings) {
            if (sighting.ip === ip && sighting.lastSeen > latest) {
                owner = id;
                latest = sighting.lastSeen;
            }
        }
        return owner;
    }
    bind(port) {
        if (!this.running) {
            return;
        }
        this.closeSocket(port);
        try {
            const socket = this.createSocket();
            this.sockets.set(port, socket);
            socket.on('error', (err) => this.scheduleRebind(port, socket, err));
            socket.on('close', () => this.scheduleRebind(port, socket, new Error('socket closed')));
            socket.on('message', (msg, rinfo) => this.handleMessage(port, msg, rinfo));
            socket.on('listening', () => this.log.debug(`Listening for Tuya announcements on UDP ${port}`));
            socket.bind(port);
        }
        catch (err) {
            this.scheduleRebind(port, this.sockets.get(port), err);
        }
    }
    closeSocket(port) {
        const socket = this.sockets.get(port);
        if (!socket) {
            return;
        }
        this.sockets.delete(port);
        try {
            socket.removeAllListeners();
            socket.on('error', () => undefined);
            socket.close();
        }
        catch {
            // already closed
        }
    }
    scheduleRebind(port, socket, err) {
        if (!this.running || (socket && this.sockets.get(port) !== socket) || this.retryTimers.has(port)) {
            return;
        }
        const message = err instanceof Error ? err.message : String(err);
        this.log.warn(`Discovery socket on UDP ${port} failed (${message}); rebinding in ${Math.round(this.retryMs / 1000)}s`);
        this.closeSocket(port);
        const timer = setTimeout(() => {
            this.retryTimers.delete(port);
            this.bind(port);
        }, this.retryMs);
        timer.unref?.();
        this.retryTimers.set(port, timer);
    }
    handleMessage(port, msg, rinfo) {
        try {
            const parsed = parseAnnouncement(msg, port);
            if (!parsed) {
                return;
            }
            const ip = rinfo.address || parsed.ip;
            this.sightings.set(parsed.id, { ip, version: parsed.version, lastSeen: this.now() });
            this.emit('seen', parsed.id);
        }
        catch (err) {
            this.log.debug(`Ignoring discovery packet: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}
//# sourceMappingURL=discovery.js.map
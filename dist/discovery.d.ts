import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
export interface Announcement {
    id: string;
    ip: string;
    version: string;
}
export interface Sighting {
    ip: string;
    version: string;
    lastSeen: number;
}
/**
 * Turns one UDP datagram into an announcement. Never throws; returns null for anything
 * that is not a decodable announcement. The returned ip is the one inside the payload;
 * callers should prefer the packet's source address.
 */
export declare function parseAnnouncement(msg: Buffer, port: number): Announcement | null;
export interface DiscoveryLogger {
    info(message: string): void;
    warn(message: string): void;
    debug(message: string): void;
}
export interface DiscoveryOptions {
    log: DiscoveryLogger;
    now?: () => number;
    ports?: number[];
    /** Delay before rebinding a failed socket. */
    retryMs?: number;
    createSocket?: () => dgram.Socket;
}
/**
 * One shared listener for Tuya LAN announcements. Keeps a live map of device ID to
 * address and protocol version. Heals itself: any socket error or unrequested close
 * leads to a rebind a few seconds later, forever. Never throws or emits 'error'.
 *
 * Events: 'seen' (id: string)
 */
export declare class Discovery extends EventEmitter {
    private readonly sightings;
    private readonly sockets;
    private readonly retryTimers;
    private readonly ports;
    private readonly retryMs;
    private readonly now;
    private readonly createSocket;
    private readonly log;
    private running;
    constructor(options: DiscoveryOptions);
    start(): void;
    stop(): void;
    lookup(id: string): Sighting | undefined;
    /** The device most recently seen announcing from this address, if any. */
    ownerOf(ip: string): string | undefined;
    private bind;
    private closeSocket;
    private scheduleRebind;
    private handleMessage;
}

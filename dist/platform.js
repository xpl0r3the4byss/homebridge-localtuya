import { parseConfig } from './config.js';
import { Discovery } from './discovery.js';
import { FanLink } from './fanLink.js';
import { TuyaAccessory } from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { createTuyaClientFactory } from './tuyaClient.js';
const TICK_INTERVAL_MS = 1000;
export class LocalTuyaPlatform {
    log;
    config;
    api;
    Service;
    Characteristic;
    /** Restored cached accessories by UUID. */
    accessories = new Map();
    links = new Map();
    handlers = [];
    discovery;
    tickTimer;
    debug = false;
    constructor(log, config, api) {
        this.log = log;
        this.config = config;
        this.api = api;
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;
        this.api.on('didFinishLaunching', () => {
            try {
                this.discoverDevices();
            }
            catch (err) {
                this.log.error(`Startup failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        });
        this.api.on('shutdown', () => this.shutdown());
    }
    /** Called by Homebridge for each accessory restored from the cache. */
    configureAccessory(accessory) {
        this.log.info('Loading accessory from cache:', accessory.displayName);
        this.accessories.set(accessory.UUID, accessory);
    }
    makeLogger() {
        return {
            info: (m) => this.log.info(m),
            warn: (m) => this.log.warn(m),
            debug: (m) => (this.debug ? this.log.info(`[debug] ${m}`) : this.log.debug(m)),
        };
    }
    discoverDevices() {
        const parsed = parseConfig(this.config, (m) => this.log.warn(m));
        this.debug = parsed.debug;
        const logger = this.makeLogger();
        const discovery = new Discovery({ log: logger });
        this.discovery = discovery;
        const toUpdate = [];
        const toRegister = [];
        const wantedUuids = new Set();
        for (const id of parsed.allIds) {
            wantedUuids.add(this.api.hap.uuid.generate(id));
        }
        for (const device of parsed.devices) {
            try {
                const uuid = this.api.hap.uuid.generate(device.id);
                let accessory = this.accessories.get(uuid);
                if (accessory) {
                    this.log.info('Restoring existing accessory from cache:', accessory.displayName);
                    toUpdate.push(accessory);
                }
                else {
                    this.log.info('Adding new accessory:', device.name);
                    accessory = new this.api.platformAccessory(device.name, uuid);
                    toRegister.push(accessory);
                }
                // Only identity goes into the cache. The local key must never be persisted there.
                accessory.context.device = { id: device.id, name: device.name };
                const link = new FanLink({
                    id: device.id,
                    name: device.name,
                    configuredIp: device.ip,
                    configuredVersion: device.version,
                    now: Date.now,
                    createClient: createTuyaClientFactory(device.id, device.key),
                    lookup: (id) => discovery.lookup(id),
                    ipOwner: (ip) => discovery.ownerOf(ip),
                    log: logger,
                });
                this.links.set(device.id, link);
                this.handlers.push(new TuyaAccessory(this, accessory, link, device.id, device.name));
            }
            catch (err) {
                this.log.error(`Could not set up "${device.name}": ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (toRegister.length > 0) {
            this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRegister);
        }
        if (toUpdate.length > 0) {
            this.api.updatePlatformAccessories(toUpdate);
        }
        // Cached accessories whose device is no longer in the config at all. Entries that are
        // present but invalid are kept, so a typo does not wipe a fan's rooms and automations.
        for (const [uuid, accessory] of this.accessories) {
            if (!wantedUuids.has(uuid)) {
                this.log.info('Removing existing accessory from cache:', accessory.displayName);
                this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
            }
        }
        discovery.on('seen', (id) => {
            const link = this.links.get(id);
            if (link) {
                link.onSighting();
                link.tick();
            }
        });
        discovery.start();
        this.tickTimer = setInterval(() => {
            for (const link of this.links.values()) {
                link.tick();
            }
        }, TICK_INTERVAL_MS);
        this.tickTimer.unref?.();
    }
    shutdown() {
        if (this.tickTimer) {
            clearInterval(this.tickTimer);
            this.tickTimer = undefined;
        }
        this.discovery?.stop();
        for (const link of this.links.values()) {
            link.destroy();
        }
    }
}
//# sourceMappingURL=platform.js.map
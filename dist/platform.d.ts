import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
export declare class LocalTuyaPlatform implements DynamicPlatformPlugin {
    readonly log: Logging;
    readonly config: PlatformConfig;
    readonly api: API;
    readonly Service: typeof Service;
    readonly Characteristic: typeof Characteristic;
    /** Restored cached accessories by UUID. */
    readonly accessories: Map<string, PlatformAccessory>;
    private readonly links;
    private readonly handlers;
    private discovery;
    private tickTimer;
    private debug;
    constructor(log: Logging, config: PlatformConfig, api: API);
    /** Called by Homebridge for each accessory restored from the cache. */
    configureAccessory(accessory: PlatformAccessory): void;
    private makeLogger;
    private discoverDevices;
    private shutdown;
}

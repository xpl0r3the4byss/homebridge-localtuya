import type { PlatformAccessory } from 'homebridge';
import type { LocalTuyaPlatform } from './platform.js';
import type { FanLink } from './fanLink.js';
/**
 * HomeKit face of one fixture: a Fanv2 and a Lightbulb service. Handlers never do I/O:
 * reads come from the link's snapshot, writes go through link.set().
 */
export declare class TuyaAccessory {
    private readonly platform;
    private readonly accessory;
    private readonly link;
    private readonly fanService;
    private readonly lightService;
    constructor(platform: LocalTuyaPlatform, accessory: PlatformAccessory, link: FanLink, deviceId: string, deviceName: string);
    private commFailure;
    private readSnapshot;
    private write;
    private setFanSpeed;
    private setBrightness;
    private pushState;
}

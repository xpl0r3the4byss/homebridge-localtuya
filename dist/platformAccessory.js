import { DP_BRIGHTNESS, DP_FAN_DIRECTION, DP_FAN_ON, DP_FAN_SPEED, DP_LIGHT_ON, brightnessDpToPercent, homeKitToDirection, percentToBrightnessDp, percentToSpeed, snapshotToHomeKit, speedToPercent, } from './mapping.js';
/**
 * HomeKit face of one fixture: a Fanv2 and a Lightbulb service. Handlers never do I/O:
 * reads come from the link's snapshot, writes go through link.set().
 */
export class TuyaAccessory {
    platform;
    accessory;
    link;
    fanService;
    lightService;
    constructor(platform, accessory, link, deviceId, deviceName) {
        this.platform = platform;
        this.accessory = accessory;
        this.link = link;
        const { Characteristic, Service } = platform;
        const info = accessory.getService(Service.AccessoryInformation);
        // Older versions added a non-standard StatusActive characteristic here; remove it from cached accessories.
        if (info.testCharacteristic(Characteristic.StatusActive)) {
            info.removeCharacteristic(info.getCharacteristic(Characteristic.StatusActive));
        }
        info
            .setCharacteristic(Characteristic.Manufacturer, 'Designers Fountain')
            .setCharacteristic(Characteristic.Model, 'Ceiling Fan DF')
            .setCharacteristic(Characteristic.SerialNumber, deviceId);
        this.fanService = accessory.getService(Service.Fanv2) || accessory.addService(Service.Fanv2);
        this.lightService = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb);
        this.fanService.setCharacteristic(Characteristic.Name, deviceName + ' Fan');
        this.lightService.setCharacteristic(Characteristic.Name, deviceName + ' Light');
        this.fanService.getCharacteristic(Characteristic.Active)
            .onGet(() => snapshotToHomeKit(this.readSnapshot()).fanActive)
            .onSet((value) => this.write({ [DP_FAN_ON]: value === Characteristic.Active.ACTIVE }));
        this.fanService.getCharacteristic(Characteristic.RotationSpeed)
            .onGet(() => snapshotToHomeKit(this.readSnapshot()).fanSpeedPercent)
            .onSet((value) => this.setFanSpeed(value));
        this.fanService.getCharacteristic(Characteristic.RotationDirection)
            .onGet(() => snapshotToHomeKit(this.readSnapshot()).fanDirection)
            .onSet((value) => this.write({ [DP_FAN_DIRECTION]: homeKitToDirection(Number(value)) }));
        this.lightService.getCharacteristic(Characteristic.On)
            .onGet(() => snapshotToHomeKit(this.readSnapshot()).lightOn)
            .onSet((value) => this.write({ [DP_LIGHT_ON]: value === true }));
        this.lightService.getCharacteristic(Characteristic.Brightness)
            .onGet(() => snapshotToHomeKit(this.readSnapshot()).lightBrightnessPercent)
            .onSet((value) => this.setBrightness(value));
        link.on('state', () => this.pushState());
        // On 'offline' nothing is pushed: hap-nodejs ignores an errored state whenever an onGet handler
        // exists, so reads fail through onGet throwing, which shows "No Response" in the Home app.
    }
    commFailure() {
        const hap = this.platform.api.hap;
        return new hap.HapStatusError(-70402 /* hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE */);
    }
    readSnapshot() {
        if (!this.link.online) {
            throw this.commFailure();
        }
        return this.link.snapshot;
    }
    async write(dps) {
        try {
            await this.link.set(dps);
        }
        catch (err) {
            this.platform.log.debug(`${this.accessory.displayName}: write failed: ${err instanceof Error ? err.message : String(err)}`);
            throw this.commFailure();
        }
    }
    async setFanSpeed(value) {
        const percent = Number(value);
        if (percent <= 0) {
            await this.write({ [DP_FAN_ON]: false });
            return;
        }
        const speed = percentToSpeed(percent);
        await this.write({ [DP_FAN_SPEED]: speed });
        // HAP stores the requested value once this handler returns; push the snapped one afterwards.
        const snapped = speedToPercent(speed);
        setTimeout(() => {
            this.fanService.updateCharacteristic(this.platform.Characteristic.RotationSpeed, snapped);
        }, 0);
    }
    async setBrightness(value) {
        const percent = Number(value);
        if (percent <= 0) {
            await this.write({ [DP_LIGHT_ON]: false });
            return;
        }
        await this.write({ [DP_BRIGHTNESS]: percentToBrightnessDp(percent) });
        const snapped = brightnessDpToPercent(percentToBrightnessDp(percent));
        setTimeout(() => {
            this.lightService.updateCharacteristic(this.platform.Characteristic.Brightness, snapped);
        }, 0);
    }
    pushState() {
        const { Characteristic } = this.platform;
        const s = snapshotToHomeKit(this.link.snapshot);
        this.fanService.updateCharacteristic(Characteristic.Active, s.fanActive);
        this.fanService.updateCharacteristic(Characteristic.RotationSpeed, s.fanSpeedPercent);
        this.fanService.updateCharacteristic(Characteristic.RotationDirection, s.fanDirection);
        this.lightService.updateCharacteristic(Characteristic.On, s.lightOn);
        this.lightService.updateCharacteristic(Characteristic.Brightness, s.lightBrightnessPercent);
    }
}
//# sourceMappingURL=platformAccessory.js.map
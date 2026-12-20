import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import type { LocalTuyaPlatform } from './platform.js';
import type { FanLink } from './fanLink.js';
import {
  DP_BRIGHTNESS, DP_FAN_DIRECTION, DP_FAN_ON, DP_FAN_SPEED, DP_LIGHT_ON,
  brightnessDpToPercent, homeKitToDirection, percentToBrightnessDp, percentToSpeed, snapshotToHomeKit, speedToPercent,
} from './mapping.js';

/**
 * HomeKit face of one fixture: a Fanv2 and a Lightbulb service. Handlers never do I/O:
 * reads come from the link's snapshot, writes go through link.set().
 */
export class TuyaAccessory {
  private readonly fanService: Service;
  private readonly lightService: Service;

  constructor(
    private readonly platform: LocalTuyaPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly link: FanLink,
    deviceId: string,
    deviceName: string,
  ) {
    const { Characteristic, Service } = platform;

    const info = accessory.getService(Service.AccessoryInformation)!;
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

  private commFailure(): Error {
    const hap = this.platform.api.hap;
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private readSnapshot(): Readonly<Record<string, unknown>> {
    if (!this.link.online) {
      throw this.commFailure();
    }
    return this.link.snapshot;
  }

  private async write(dps: Record<string, unknown>): Promise<void> {
    try {
      await this.link.set(dps);
    } catch (err) {
      this.platform.log.debug(`${this.accessory.displayName}: write failed: ${err instanceof Error ? err.message : String(err)}`);
      throw this.commFailure();
    }
  }

  private async setFanSpeed(value: CharacteristicValue): Promise<void> {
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

  private async setBrightness(value: CharacteristicValue): Promise<void> {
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

  private pushState(): void {
    const { Characteristic } = this.platform;
    const s = snapshotToHomeKit(this.link.snapshot);
    this.fanService.updateCharacteristic(Characteristic.Active, s.fanActive);
    this.fanService.updateCharacteristic(Characteristic.RotationSpeed, s.fanSpeedPercent);
    this.fanService.updateCharacteristic(Characteristic.RotationDirection, s.fanDirection);
    this.lightService.updateCharacteristic(Characteristic.On, s.lightOn);
    this.lightService.updateCharacteristic(Characteristic.Brightness, s.lightBrightnessPercent);
  }
}

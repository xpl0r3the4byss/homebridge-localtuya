/**
 * Pure conversions between Tuya data points and HomeKit values.
 *
 * DP 20 light on (bool), 22 brightness (10..1000), 51 fan on (bool),
 * 53 fan speed (1..6), 54 fan direction ('forward' | 'reverse').
 */
export declare const DP_LIGHT_ON = "20";
export declare const DP_BRIGHTNESS = "22";
export declare const DP_FAN_ON = "51";
export declare const DP_FAN_SPEED = "53";
export declare const DP_FAN_DIRECTION = "54";
export declare const MIN_SPEED = 1;
export declare const MAX_SPEED = 6;
export declare const MIN_BRIGHTNESS_DP = 10;
export declare const MAX_BRIGHTNESS_DP = 1000;
/** HAP RotationDirection values. */
export declare const CLOCKWISE = 0;
export declare const COUNTER_CLOCKWISE = 1;
export declare function percentToSpeed(percent: number): number;
export declare function speedToPercent(speed: number): number;
export declare function percentToBrightnessDp(percent: number): number;
export declare function brightnessDpToPercent(dp: number): number;
export declare function directionToHomeKit(dp: unknown): number;
export declare function homeKitToDirection(value: number): 'forward' | 'reverse';
export interface HomeKitState {
    fanActive: 0 | 1;
    fanSpeedPercent: number;
    fanDirection: number;
    lightOn: boolean;
    lightBrightnessPercent: number;
}
/** Converts a data point snapshot into HomeKit values, using safe defaults for anything not seen yet. */
export declare function snapshotToHomeKit(snapshot: Readonly<Record<string, unknown>>): HomeKitState;

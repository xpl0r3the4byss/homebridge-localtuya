/**
 * Pure conversions between Tuya data points and HomeKit values.
 *
 * DP 20 light on (bool), 22 brightness (10..1000), 51 fan on (bool),
 * 53 fan speed (1..6), 54 fan direction ('forward' | 'reverse').
 */

export const DP_LIGHT_ON = '20';
export const DP_BRIGHTNESS = '22';
export const DP_FAN_ON = '51';
export const DP_FAN_SPEED = '53';
export const DP_FAN_DIRECTION = '54';

export const MIN_SPEED = 1;
export const MAX_SPEED = 6;
export const MIN_BRIGHTNESS_DP = 10;
export const MAX_BRIGHTNESS_DP = 1000;

/** HAP RotationDirection values. */
export const CLOCKWISE = 0;
export const COUNTER_CLOCKWISE = 1;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function percentToSpeed(percent: number): number {
  return clamp(Math.round(percent * MAX_SPEED / 100), MIN_SPEED, MAX_SPEED);
}

export function speedToPercent(speed: number): number {
  return Math.round(clamp(speed, MIN_SPEED, MAX_SPEED) * 100 / MAX_SPEED);
}

export function percentToBrightnessDp(percent: number): number {
  return clamp(Math.round(percent * 10), MIN_BRIGHTNESS_DP, MAX_BRIGHTNESS_DP);
}

export function brightnessDpToPercent(dp: number): number {
  return clamp(Math.round(dp / 10), 1, 100);
}

export function directionToHomeKit(dp: unknown): number {
  return dp === 'reverse' ? CLOCKWISE : COUNTER_CLOCKWISE;
}

export function homeKitToDirection(value: number): 'forward' | 'reverse' {
  return value === CLOCKWISE ? 'reverse' : 'forward';
}

export interface HomeKitState {
  fanActive: 0 | 1;
  fanSpeedPercent: number;
  fanDirection: number;
  lightOn: boolean;
  lightBrightnessPercent: number;
}

/** Converts a data point snapshot into HomeKit values, using safe defaults for anything not seen yet. */
export function snapshotToHomeKit(snapshot: Readonly<Record<string, unknown>>): HomeKitState {
  const speed = snapshot[DP_FAN_SPEED];
  const brightness = snapshot[DP_BRIGHTNESS];
  return {
    fanActive: snapshot[DP_FAN_ON] === true ? 1 : 0,
    fanSpeedPercent: speedToPercent(typeof speed === 'number' ? speed : MIN_SPEED),
    fanDirection: directionToHomeKit(snapshot[DP_FAN_DIRECTION]),
    lightOn: snapshot[DP_LIGHT_ON] === true,
    lightBrightnessPercent: brightnessDpToPercent(typeof brightness === 'number' ? brightness : MIN_BRIGHTNESS_DP),
  };
}

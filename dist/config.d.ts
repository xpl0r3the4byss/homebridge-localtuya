export interface DeviceConfig {
    name: string;
    id: string;
    key: string;
    ip?: string;
    version?: string;
    type: string;
}
export interface ValidatedConfig {
    devices: DeviceConfig[];
    /** Every id present in the config, valid entry or not (used to keep cached accessories of broken entries). */
    allIds: Set<string>;
    debug: boolean;
}
/** Validates the platform block. Never throws; bad entries are skipped with a warning that never contains the key. */
export declare function parseConfig(config: unknown, warn: (message: string) => void): ValidatedConfig;

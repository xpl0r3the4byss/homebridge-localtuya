import TuyAPI from 'tuyapi';
/** Builds the factory that FanLink calls for every connection attempt. The key never leaves this closure. */
export function createTuyaClientFactory(id, key) {
    return (target) => new TuyAPI({
        id,
        key,
        ip: target.ip,
        version: target.version,
        issueGetOnConnect: false,
    });
}
//# sourceMappingURL=tuyaClient.js.map
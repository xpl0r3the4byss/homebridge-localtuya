/**
 * Read-only probe. Starts discovery and one FanLink per configured device, prints what
 * happens, then a summary. It never calls link.set(), so it cannot write to a fan.
 *
 *   node dist/probe.js --config /homebridge/config.json --seconds 120
 */
import { readFileSync } from 'node:fs';
import { parseConfig } from './config.js';
import { Discovery } from './discovery.js';
import { FanLink } from './fanLink.js';
import { PLATFORM_NAME } from './settings.js';
import { createTuyaClientFactory } from './tuyaClient.js';
function arg(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function stamp() {
    return new Date().toISOString();
}
function out(message) {
    console.log(`${stamp()} ${message}`);
}
function main() {
    const configPath = arg('config', '/homebridge/config.json');
    const seconds = Number(arg('seconds', '120'));
    if (!Number.isFinite(seconds) || seconds <= 0) {
        console.error('--seconds must be a positive number');
        process.exit(2);
    }
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    const block = (raw.platforms ?? []).find((p) => typeof p.platform === 'string' && p.platform.split('.').pop() === PLATFORM_NAME);
    if (!block) {
        console.error(`No "${PLATFORM_NAME}" platform block found in ${configPath}`);
        process.exit(2);
    }
    const parsed = parseConfig(block, (m) => out(`config warning: ${m}`));
    out(`probing ${parsed.devices.length} device(s) for ${seconds}s (read-only: no writes will be sent)`);
    const log = {
        info: (m) => out(`info  ${m}`),
        warn: (m) => out(`warn  ${m}`),
        debug: (m) => out(`debug ${m}`),
    };
    const discovery = new Discovery({ log });
    const links = new Map();
    for (const device of parsed.devices) {
        const link = new FanLink({
            id: device.id,
            name: device.name,
            configuredIp: device.ip,
            configuredVersion: device.version,
            now: Date.now,
            createClient: createTuyaClientFactory(device.id, device.key),
            lookup: (id) => discovery.lookup(id),
            ipOwner: (ip) => discovery.ownerOf(ip),
            log,
        });
        link.on('online', () => out(`link  ${device.name}: ONLINE at ${link.ip}`));
        link.on('offline', () => out(`link  ${device.name}: OFFLINE`));
        link.on('state', (snapshot) => out(`state ${device.name}: ${JSON.stringify(snapshot)}`));
        links.set(device.id, link);
    }
    discovery.on('seen', (id) => {
        const s = discovery.lookup(id);
        const link = links.get(id);
        out(`seen  ${link ? link.name : id}${link ? '' : ' (not configured)'} at ${s?.ip} protocol ${s?.version}`);
        if (link) {
            link.onSighting();
            link.tick();
        }
    });
    discovery.start();
    const timer = setInterval(() => links.forEach((l) => l.tick()), 1000);
    setTimeout(() => {
        clearInterval(timer);
        discovery.stop();
        console.log('\nSummary');
        for (const device of parsed.devices) {
            const link = links.get(device.id);
            const s = discovery.lookup(device.id);
            const stats = link.stats;
            console.log(`  ${device.name}: ${link.online ? 'ONLINE' : 'offline'}, ip ${s?.ip ?? link.ip ?? 'unknown'}, ` +
                `protocol ${s?.version ?? link.version}, ${stats.stateUpdates} state update(s), ${stats.reconnects} reconnect(s)`);
            link.destroy();
        }
        process.exit(0);
    }, seconds * 1000);
}
main();
//# sourceMappingURL=probe.js.map
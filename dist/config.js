function describeEntry(entry, index) {
    if (entry && typeof entry === 'object') {
        const d = entry;
        if (typeof d.name === 'string' && d.name) {
            return `device #${index + 1} ("${d.name}")`;
        }
        if (typeof d.id === 'string' && d.id) {
            return `device #${index + 1} (id ${d.id})`;
        }
    }
    return `device #${index + 1}`;
}
/** Validates the platform block. Never throws; bad entries are skipped with a warning that never contains the key. */
export function parseConfig(config, warn) {
    const result = { devices: [], allIds: new Set(), debug: false };
    if (!config || typeof config !== 'object') {
        return result;
    }
    const block = config;
    result.debug = block.debug === true;
    if (block.devices === undefined) {
        return result;
    }
    if (!Array.isArray(block.devices)) {
        warn('"devices" must be a list; ignoring it');
        return result;
    }
    block.devices.forEach((entry, index) => {
        const label = describeEntry(entry, index);
        if (!entry || typeof entry !== 'object') {
            warn(`Skipping ${label}: not an object`);
            return;
        }
        const d = entry;
        if (typeof d.id === 'string' && d.id.trim()) {
            result.allIds.add(d.id.trim());
        }
        const problems = [];
        if (typeof d.name !== 'string' || !d.name.trim()) {
            problems.push('"name" is missing');
        }
        if (typeof d.id !== 'string' || !d.id.trim()) {
            problems.push('"id" is missing');
        }
        if (typeof d.key !== 'string' || d.key.length !== 16) {
            problems.push('"key" must be exactly 16 characters');
        }
        if (d.ip !== undefined && d.ip !== '' && typeof d.ip !== 'string') {
            problems.push('"ip" must be text');
        }
        if (d.type !== undefined && d.type !== 'fanLight') {
            problems.push(`unsupported type "${String(d.type)}"`);
        }
        if (problems.length > 0) {
            warn(`Skipping ${label}: ${problems.join('; ')}`);
            return;
        }
        const id = d.id.trim();
        if (result.devices.some((x) => x.id === id)) {
            warn(`Skipping ${label}: duplicate id`);
            return;
        }
        result.devices.push({
            name: d.name.trim(),
            id,
            key: d.key,
            ip: typeof d.ip === 'string' && d.ip.trim() ? d.ip.trim() : undefined,
            version: d.version !== undefined && d.version !== '' ? String(d.version) : undefined,
            type: 'fanLight',
        });
    });
    return result;
}
//# sourceMappingURL=config.js.map
# homebridge-localtuya

Homebridge platform plugin (TypeScript, ESM) that controls Designers Fountain ceiling fan/light fixtures
over the LAN with `tuyapi` (Tuya protocol 3.3). It runs unattended at a house where nobody can restart it,
so the guiding rule is: after any failure it must recover by itself.

## Architecture

- `src/discovery.ts` - one shared UDP listener (6666 plaintext, 6667 encrypted with the well-known key) that
  keeps a live map of device ID to IP and protocol version. `parseAnnouncement()` is pure and never throws.
  Rebinds itself after any socket error or close. This is why DHCP address changes do not matter.
- `src/fanLink.ts` - one `FanLink` per fixture; owns the connection lifecycle. It is level-triggered: the
  platform calls `tick()` about once a second (and immediately when discovery sees the device) and each tick
  decides what to do from the state and the clock. No attempt depends on a previously scheduled timer, so it
  cannot get stuck. There is no give-up state. Clock, client factory, discovery lookup and logger are injected.
  Writes reject at once when offline, are coalesced for about 50 ms into one `multiple` message, and never queue.
  A link never connects to an address that discovery says now belongs to a different device (`ipOwner`), because
  routers hand a switched-off fan's old address to something else.
- `src/mapping.ts` + `src/platformAccessory.ts` - pure data point to HomeKit conversions and the Fanv2 +
  Lightbulb services. `onGet` never does I/O; it throws `HapStatusError(SERVICE_COMMUNICATION_FAILURE)` when the
  link is offline so Home shows "No Response".
- `src/platform.ts`, `src/config.ts` - wiring, config validation (a bad entry is skipped with a warning), one tick interval.
- `src/tuyaClient.ts` - the only place that constructs `tuyapi`. `src/probe.ts` - read-only CLI check (never writes).

Data points: 20 light on, 22 brightness 10..1000, 51 fan on, 53 speed 1..6, 54 direction forward/reverse.

## tuyapi traps (7.7.1, verified from its source)

- `'error'` can carry a string, not just an `Error`; normalise before touching `.message`.
- An instance with no `'error'` listener crashes the process when it emits one. Attach listeners first.
- `disconnect()` returns early if tuyapi does not consider itself connected, leaving a hung socket alive.
  Teardown must also destroy `instance.client`.
- `get()`/`set()` open a connection themselves (with internal retries) if called while disconnected. After
  teardown `FanLink` replaces `connect()` on the dead instance so those retries cannot open a stray socket.
- `get()` has no timeout of its own; `FanLink` enforces deadlines from `tick()`.
- Never reuse an instance. Never issue a `get` and a `set` concurrently (responses are matched by sequence number).
- It never reconnects; a dropped socket arrives as `'disconnected'`. Use `issueGetOnConnect: false`.

## HomeKit identity (do not change; the bridge is paired and rooms/automations depend on it)

- `PLUGIN_NAME` `homebridge-localtuya`, `PLATFORM_NAME` `LocalTuya` in `src/settings.ts`.
- Accessory UUID is `api.hap.uuid.generate(device.id)`; one accessory per fixture with `Fanv2` and `Lightbulb`
  via `getService(...) || addService(...)`, no subtypes. Never rename cached accessories.
- Config shape `{ name, devices: [{ name, id, key, ip?, version?, type }] }` must keep working.
- Never persist the local key in `accessory.context` (only `{ id, name }`), never log it, never put real
  device IDs, keys or IPs in the repo.

## Build and test

- `dist/` is committed on purpose. Run `npm run build` and commit the result. NEVER add `dist` to `.gitignore`.
- `npm run lint`, `npm run build`, `npm test` (node:test via tsx, all fakes, no network needed) and
  `npm run typecheck` (type-checks the tests) must all pass with zero warnings.
- Probe, inside the Homebridge container, before enabling the plugin:
  `node dist/probe.js --config /homebridge/config.json --seconds 120`
- Production runs Node 24; do not use APIs newer than Node 22.

## Version Management

### Publishing to npm
Always use the npm access token for publishing:
```bash
# First configure npm with your access token
npm config set //registry.npmjs.org/:_authToken=<your-npm-token>

# Then publish with beta tag
npm publish --tag beta
```

### Version Scripts
Use these npm scripts to manage versions:

```bash
npm run version:beta    # Bump beta version (0.0.1-beta.1 -> 0.0.1-beta.2)
npm run version:patch   # Patch version for bug fixes
npm run version:minor   # Minor version for new features
npm run version:major   # Major version for breaking changes
```

### When to Use Each Version Type

#### Patch Version (0.0.X)
- Bug fixes that don't change functionality
- Performance improvements
- Error handling improvements
- Log message changes
- Documentation updates

#### Minor Version (0.X.0)
- New features that maintain backward compatibility
- New device type support
- New configuration options
- Dependency updates that don't require code changes
- Deprecation notices for future breaking changes

#### Major Version (X.0.0)
- Breaking changes to configuration format
- Removal of deprecated features
- Major dependency updates requiring code changes
- Changes that require users to modify their setup

#### Beta Version (X.Y.Z-beta.N)
- All changes during beta development
- Increment beta number for each published beta
- Move to stable version when thoroughly tested

# homebridge-localtuya

A Homebridge plugin for controlling Tuya devices locally without cloud dependencies. Currently optimized for fan/light combination devices, specifically Designers Fountain ceiling fans.

## Features

- Local control of Tuya devices, no cloud dependency
- Finds fans on the network by their own UDP announcements, so DHCP address changes need no config change
- Holds one connection per fan, reconnects forever with backoff, and recovers by itself
- Shows "No Response" in the Home app while a fan is unreachable (a fan whose wall switch is off is normal)
- HomeKit services per fixture: fan (on/off, speed in 6 steps, direction) and light (on/off, brightness)

## Prerequisites

1. Homebridge installed and running, on the same network (and broadcast domain) as the fans
2. Fans set up in the Tuya / Smart Life app
3. Each fan's device ID and local key (see [Obtaining Device Keys](#obtaining-device-keys))

## Installation

```bash
npm install -g homebridge-localtuya
```

## Configuration

Configure through the Homebridge UI or `config.json`:

```json
{
  "platforms": [
    {
      "platform": "LocalTuya",
      "name": "LocalTuya",
      "debug": false,
      "devices": [
        {
          "name": "Example Fan",
          "id": "00000000000000000000",
          "key": "0123456789abcdef",
          "ip": "192.0.2.10",
          "version": "3.3",
          "type": "fanLight"
        }
      ]
    }
  ]
}
```

- `name` (required): display name in HomeKit
- `id` (required): Tuya device ID
- `key` (required): local key, exactly 16 characters
- `type`: only `fanLight` is supported
- `ip` (optional): fallback address used only until the fan is seen on the network
- `version` (optional): protocol version used only until the fan announces its own; defaults to 3.3
- `debug` (optional, platform level): put detailed connection logging in the normal log

A bad device entry is skipped with a warning; the others keep working. Discovery listens on UDP ports 6666
and 6667, so the Homebridge host needs to receive broadcasts (host networking when using Docker).

## Verifying before enabling

A read-only probe never writes to a fan. From the Homebridge host or container:

```bash
node dist/probe.js --config /homebridge/config.json --seconds 120
```

It prints discovery sightings, connection changes and state updates, then a per-fan summary.

## Obtaining Device Keys

### Method 1: Smart Life App 

1. Install Smart Life app and add your devices
2. Use third-party tools to extract local keys from the app
3. Note down device IDs and local keys

### Method 2: IoT Platform

1. Create Account:
   - Visit [iot.tuya.com](https://iot.tuya.com)
   - Register for a developer account
   - Select your data center based on location

2. Create Cloud Project:
   - Go to Cloud > Development
   - Create new project
   - Select "Smart Home" industry and development method

3. Configure API Access:
   - Enable required services:
     - Industry Basic Service
     - Smart Home Basic Service
     - Device Status Notification APIs
   - Note your Access ID and Secret

4. Link Devices:
   - Navigate to Cloud > Your Project > Devices
   - Click "Link Tuya App Account"
   - Use Smart Life app to scan QR code
   - Authorize connection

5. Get Device Information:
   - Device IDs and local keys will be visible in the linked devices section
   - Note: IoT platform access to local keys is limited and may not work for all devices

## Supported Devices

Designers Fountain ceiling fan/light fixtures (Tuya protocol 3.3). Data points used: 20 light on, 22 brightness,
51 fan on, 53 speed (1 to 6), 54 direction.

## Troubleshooting

1. Check the log: connection changes are logged once, and a fan that stays offline is mentioned at most hourly.
2. A fan that is off at its wall switch is offline until the switch is turned back on; it reconnects within seconds.
3. "the local key may have changed" means the fan answers but its key no longer works (for example it was
   re-paired in the Tuya app); fetch the new key and update the config.
4. Enable `debug` for per-attempt detail.

## Development

```bash
npm install
npm run lint && npm run build && npm test
```

`dist/` is committed on purpose; rebuild it before committing.

## License

Apache-2.0

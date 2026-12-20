import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Sighting } from '../src/discovery.js';
import {
  BACKOFF_MAX_MS, CONNECT_DEADLINE_MS, FanLink, OfflineError, REFRESH_INTERVAL_MS, SILENCE_LIMIT_MS,
} from '../src/fanLink.js';
import type { ClientTarget, TuyaClientLike } from '../src/tuyaClient.js';

const ID = 'fakedeviceid0000001';
const DPS = { '20': false, '22': 500, '51': true, '53': 3, '54': 'forward', '57': 1 };

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res; reject = rej; 
  });
  return { promise, resolve, reject };
}
const settle = () => new Promise<void>((r) => setImmediate(r));

class FakeClient extends EventEmitter implements TuyaClientLike {
  connectMode: 'ok' | 'hang' | 'fail' = 'ok';
  getMode: 'ok' | 'hang' | 'fail' = 'ok';
  setMode: 'ok' | 'hang' | 'fail' = 'ok';
  disconnectCalls = 0;
  socketDestroyed = false;
  getCalls = 0;
  setCalls: Array<Record<string, unknown>> = [];
  client = { destroy: () => {
    this.socketDestroyed = true; 
  } };
  connect(): Promise<unknown> {
    if (this.connectMode === 'hang') {
      return new Promise(() => undefined); 
    }
    if (this.connectMode === 'fail') {
      return Promise.reject(new Error('ECONNREFUSED')); 
    }
    return Promise.resolve(true);
  }
  disconnect(): void {
    this.disconnectCalls++; 
  }
  get(): Promise<unknown> {
    this.getCalls++;
    if (this.getMode === 'hang') {
      return new Promise(() => undefined); 
    }
    if (this.getMode === 'fail') {
      return Promise.reject(new Error('get failed')); 
    }
    return Promise.resolve({ dps: { ...DPS } });
  }
  set(options: { multiple: true; data: Record<string, unknown> }): Promise<unknown> {
    this.setCalls.push(options.data);
    if (this.setMode === 'hang') {
      return new Promise(() => undefined); 
    }
    if (this.setMode === 'fail') {
      return Promise.reject(new Error('Timeout waiting for status response')); 
    }
    return Promise.resolve({ dps: options.data });
  }
}

function harness(opts: { configuredIp?: string; sighting?: Sighting } = {}) {
  const h = {
    owners: {} as Record<string, string>,
    t: 1_000_000,
    clients: [] as FakeClient[],
    targets: [] as ClientTarget[],
    sighting: opts.sighting,
    setup: ((): void => undefined) as (c: FakeClient) => void,
    infos: [] as string[],
    warns: [] as string[],
    timers: [] as Array<() => void>,
    link: undefined as unknown as FanLink,
    async advance(ms: number) {
      h.t += ms; h.link.tick(); await settle(); 
    },
    async tick() {
      h.link.tick(); await settle(); 
    },
    fireTimers() {
      const t = h.timers.splice(0); t.forEach((fn) => fn()); 
    },
  };
  h.link = new FanLink({
    id: ID,
    name: 'Test Fan',
    configuredIp: opts.configuredIp,
    now: () => h.t,
    createClient: (target) => {
      const c = new FakeClient();
      h.setup(c);
      h.clients.push(c);
      h.targets.push(target);
      return c;
    },
    lookup: () => h.sighting,
    ipOwner: (ip) => h.owners[ip],
    log: { info: (m) => h.infos.push(m), warn: (m) => h.warns.push(m), debug: () => undefined },
    setTimer: (fn) => {
      h.timers.push(fn); return h.timers.length; 
    },
    clearTimer: () => undefined,
  });
  return h;
}

test('comes online only after the first full state arrives', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.getMode = 'hang'; 
  };
  const events: string[] = [];
  h.link.on('online', () => events.push('online'));
  await h.tick();
  assert.equal(h.link.online, false);
  assert.deepEqual(h.targets[0], { ip: '192.0.2.1', version: '3.3' });
  assert.equal(h.clients[0].getCalls, 1);
  assert.deepEqual(events, []);

  h.setup = () => undefined;
  await h.advance(CONNECT_DEADLINE_MS + 1);   // abandons the hung attempt
  await h.advance(2000);                       // retries
  assert.equal(h.link.online, true);
  assert.deepEqual(events, ['online']);
  assert.equal(h.link.snapshot['53'], 3);
});

test('no target means no attempt; discovery provides one', async () => {
  const h = harness();
  await h.tick();
  assert.equal(h.clients.length, 0);
  h.sighting = { ip: '192.0.2.7', version: '3.4', lastSeen: h.t };
  h.link.onSighting();
  await h.tick();
  assert.deepEqual(h.targets[0], { ip: '192.0.2.7', version: '3.4' });
  assert.equal(h.link.online, true);
});

test('a connect that never completes is abandoned, socket destroyed, and retried', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.connectMode = 'hang'; 
  };
  await h.tick();
  assert.equal(h.clients.length, 1);
  await h.advance(CONNECT_DEADLINE_MS - 1000);
  assert.equal(h.clients[0].socketDestroyed, false);
  await h.advance(1500);
  assert.equal(h.clients[0].socketDestroyed, true);
  assert.equal(h.clients[0].disconnectCalls, 1);
  h.setup = () => undefined;
  await h.advance(2000);
  assert.equal(h.clients.length, 2);
  assert.equal(h.link.online, true);
});

test('backoff grows, caps at 30s, and resets on success', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.connectMode = 'fail'; 
  };
  const gaps: number[] = [];
  let last = h.t;
  for (let i = 0; i < 8; i++) {
    const before = h.clients.length;
    while (h.clients.length === before) {
      await h.advance(1000);
    }
    gaps.push(h.t - last);
    last = h.t;
  }
  // first attempt is immediate; after that 2s, 4s, 8s, 16s, 30s, 30s, 30s
  assert.deepEqual(gaps.slice(1), [2000, 4000, 8000, 16000, BACKOFF_MAX_MS, BACKOFF_MAX_MS, BACKOFF_MAX_MS]);

  h.setup = () => undefined;
  while (!h.link.online) {
    await h.advance(1000);
  }
  // drop, then the next retry waits only the base delay
  h.clients[h.clients.length - 1].emit('disconnected');
  await settle();
  assert.equal(h.link.online, false);
  const n = h.clients.length;
  await h.advance(1000);
  assert.equal(h.clients.length, n);
  await h.advance(1000);
  assert.equal(h.clients.length, n + 1);
  assert.equal(h.link.online, true);
});

test('a disconnected event while online goes offline, then reconnects', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  const events: string[] = [];
  h.link.on('online', () => events.push('online'));
  h.link.on('offline', () => events.push('offline'));
  await h.tick();
  assert.equal(h.link.online, true);
  h.clients[0].emit('disconnected');
  await settle();
  assert.equal(h.link.online, false);
  await h.advance(2000);
  assert.equal(h.link.online, true);
  assert.deepEqual(events, ['online', 'offline', 'online']);
  assert.equal(h.link.stats.reconnects, 1);
});

test('silence longer than the liveness window tears down and reconnects', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  await h.advance(20000);
  h.clients[0].emit('heartbeat');
  await h.advance(SILENCE_LIMIT_MS - 1000);
  assert.equal(h.link.online, true);
  await h.advance(2000);
  assert.equal(h.link.online, false);
  assert.equal(h.clients[0].disconnectCalls, 1);
  await h.advance(2000);
  assert.equal(h.link.online, true);
  assert.equal(h.clients.length, 2);
});

test('requests full state again every minute and tears down if that fails', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  assert.equal(h.clients[0].getCalls, 1);
  for (let i = 0; i < 6; i++) {
    await h.advance(10000); h.clients[0].emit('heartbeat'); 
  }
  assert.equal(h.clients[0].getCalls, 2);
  h.clients[0].getMode = 'fail';
  for (let i = 0; i < 6 && h.link.online; i++) {
    await h.advance(10000); h.clients[0].emit('heartbeat'); 
  }
  assert.equal(h.link.online, false);
  assert.ok(REFRESH_INTERVAL_MS > 0);
});

test('partial updates are merged into the snapshot', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  const seen: unknown[] = [];
  h.link.on('state', (s) => seen.push(s));
  h.clients[0].emit('dp-refresh', { dps: { '53': 5 } });
  h.clients[0].emit('data', { dps: { '20': true } });
  h.clients[0].emit('data', 'garbage');
  assert.equal(h.link.snapshot['53'], 5);
  assert.equal(h.link.snapshot['20'], true);
  assert.equal(h.link.snapshot['57'], 1);
  assert.equal(seen.length, 2);
});

test('a new IP from discovery is used by the very next attempt', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.connectMode = 'fail'; 
  };
  await h.tick();
  await h.advance(2000);
  await h.advance(4000);
  assert.equal(h.targets.length, 3);
  assert.equal(h.targets[2].ip, '192.0.2.1');
  // now in an 8 s backoff; discovery announces a new address
  h.sighting = { ip: '192.0.2.99', version: '3.3', lastSeen: h.t };
  h.setup = () => undefined;
  h.link.onSighting();
  await h.tick();
  assert.equal(h.targets[3].ip, '192.0.2.99');
  assert.equal(h.link.online, true);
});

test('a device reappearing after a long absence is retried at once', async () => {
  const h = harness();
  h.sighting = { ip: '192.0.2.5', version: '3.3', lastSeen: h.t };
  h.link.onSighting();
  h.setup = (c) => {
    c.connectMode = 'fail'; 
  };
  await h.tick();
  for (let i = 0; i < 12; i++) {
    await h.advance(5000); 
  }   // backoff is now at its cap
  const before = h.clients.length;
  h.setup = () => undefined;
  h.link.onSighting();                                      // seen again after > 20 s of silence
  await h.tick();
  assert.equal(h.clients.length, before + 1);
  assert.equal(h.link.online, true);
});

test('regular sightings do not reset the backoff of a fan that refuses connections', async () => {
  const h = harness();
  h.sighting = { ip: '192.0.2.5', version: '3.3', lastSeen: h.t };
  h.link.onSighting();
  h.setup = (c) => {
    c.connectMode = 'fail'; 
  };
  await h.tick();
  await h.advance(2000);
  await h.advance(4000);
  const before = h.clients.length;
  for (let i = 0; i < 5; i++) {
    await h.advance(1000); h.link.onSighting(); await h.tick(); 
  }
  assert.equal(h.clients.length, before);
});

test('an error event with a string payload does not throw', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  assert.doesNotThrow(() => h.clients[0].emit('error', 'json obj data unvalid'));
  assert.doesNotThrow(() => h.clients[0].emit('error', new Error('x')));
  assert.doesNotThrow(() => h.clients[0].emit('error', undefined));
  assert.equal(h.link.online, true);
});

test('events from a torn-down client are ignored and cannot crash', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  const first = h.clients[0];
  first.emit('disconnected');
  await settle();
  await h.advance(2000);
  assert.equal(h.link.online, true);
  const second = h.clients[1];
  assert.equal(first.listenerCount('data'), 0);
  assert.doesNotThrow(() => first.emit('error', 'late error'));
  first.emit('data', { dps: { '53': 6 } });
  first.emit('disconnected');
  assert.equal(h.link.snapshot['53'], 3);
  assert.equal(h.link.online, true);
  assert.equal(second.disconnectCalls, 0);
});

test('set while offline rejects immediately', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await assert.rejects(h.link.set({ '51': true }), OfflineError);
});

test('two sets in the same instant produce one multiple message; snapshot updated on ack', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  const a = h.link.set({ '51': true });
  const b = h.link.set({ '53': 2 });
  const c = h.link.set({ '53': 4 });
  h.fireTimers();
  await Promise.all([a, b, c]);
  assert.deepEqual(h.clients[0].setCalls, [{ '51': true, '53': 4 }]);
  assert.equal(h.link.snapshot['53'], 4);
});

test('writes arriving while one is in flight merge into the next message', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  const d = deferred<unknown>();
  h.clients[0].set = (o) => {
    h.clients[0].setCalls.push(o.data); return d.promise; 
  };
  const first = h.link.set({ '20': true });
  h.fireTimers();
  const second = h.link.set({ '22': 100 });
  const third = h.link.set({ '22': 200 });
  assert.equal(h.timers.length, 0);
  h.clients[0].set = (o) => {
    h.clients[0].setCalls.push(o.data); return Promise.resolve({}); 
  };
  d.resolve({});
  await Promise.all([first, second, third]);
  assert.deepEqual(h.clients[0].setCalls, [{ '20': true }, { '22': 200 }]);
});

test('a set that fails rejects its callers and causes a reconnect', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  h.clients[0].setMode = 'fail';
  const a = h.link.set({ '51': true });
  const b = h.link.set({ '53': 2 });
  h.fireTimers();
  await assert.rejects(a);
  await assert.rejects(b);
  assert.equal(h.link.online, false);
  assert.equal(h.link.snapshot['51'], true);
  await h.advance(2000);
  assert.equal(h.link.online, true);
  assert.equal(h.clients.length, 2);
});

test('a set that never answers is failed by the deadline', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  h.clients[0].setMode = 'hang';
  const a = h.link.set({ '51': true });
  const rejected = assert.rejects(a);
  h.fireTimers();
  await settle();
  await h.advance(5000);
  h.clients[0].emit('heartbeat');
  await h.advance(4000);
  await rejected;
  assert.equal(h.link.online, false);
});

test('a write waiting at teardown is rejected, not left hanging', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  await h.tick();
  const a = h.link.set({ '51': true });
  h.clients[0].emit('disconnected');
  await assert.rejects(a, OfflineError);
});

test('after 500 consecutive failures the link is still scheduling attempts', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.connectMode = 'fail'; 
  };
  for (let i = 0; i < 500; i++) {
    const before = h.clients.length;
    let guard = 0;
    while (h.clients.length === before && guard++ < 100) {
      await h.advance(1000);
    }
    assert.equal(h.clients.length, before + 1, `attempt ${i} was not made`);
  }
  h.setup = () => undefined;
  for (let i = 0; i < 40 && !h.link.online; i++) {
    await h.advance(1000); 
  }
  assert.equal(h.link.online, true);
});

test('offline logging is quiet: one line, then an hourly reminder', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.connectMode = 'fail'; 
  };
  for (let i = 0; i < 100; i++) {
    await h.advance(30000); 
  }
  const offlineLines = h.infos.filter((m) => m.includes('cannot reach') || m.includes('still offline'));
  assert.ok(offlineLines.length >= 1 && offlineLines.length <= 2, `got ${offlineLines.length}`);
  assert.ok(h.infos.every((m) => !m.includes('key') || m.includes('local key')));
});

test('repeated unreadable state with a visible device hints at a changed key, once', async () => {
  const h = harness();
  h.setup = (c) => {
    c.getMode = 'hang'; 
  };
  for (let i = 0; i < 30; i++) {
    h.sighting = { ip: '192.0.2.5', version: '3.3', lastSeen: h.t };
    await h.advance(10000);
  }
  assert.equal(h.warns.filter((m) => m.includes('local key may have changed')).length, 1);
});

test('events and failures from a hung client do not leave stale listeners', async () => {
  const h = harness({ configuredIp: '192.0.2.1' });
  h.setup = (c) => {
    c.getMode = 'hang'; 
  };
  await h.tick();
  await h.advance(CONNECT_DEADLINE_MS + 1);
  assert.equal(h.clients[0].listenerCount('data'), 0);
  assert.equal(h.clients[0].listenerCount('error'), 1);
  const err = await h.clients[0].connect().catch((e: Error) => e.message);
  assert.equal(err, 'client torn down');
});

test('never connects to an address that discovery says belongs to another device', async () => {
  const h = harness({ configuredIp: '10.0.0.5' });
  h.owners['10.0.0.5'] = 'someotherdevice00001';
  await h.tick();
  await h.advance(60_000);
  assert.equal(h.clients.length, 0, 'no attempt while the address belongs to another device');
  assert.equal(h.link.online, false);

  // The fan announces itself at its own address: connect there at once.
  h.sighting = { ip: '10.0.0.9', version: '3.3', lastSeen: h.t };
  h.link.onSighting();
  await h.tick();
  assert.equal(h.targets.at(-1)?.ip, '10.0.0.9');
  assert.equal(h.link.online, true);
});

test('an address owned by this same device is used normally', async () => {
  const h = harness({ configuredIp: '10.0.0.5' });
  h.owners['10.0.0.5'] = ID;
  await h.tick();
  assert.equal(h.targets.at(-1)?.ip, '10.0.0.5');
  assert.equal(h.link.online, true);
});

test('a last-known address taken over by another device is abandoned until the fan reappears', async () => {
  const h = harness({ sighting: { ip: '10.0.0.7', version: '3.3', lastSeen: 1_000_000 } });
  await h.tick();
  assert.equal(h.link.online, true);
  h.setup = (c) => {
    c.connectMode = 'fail';
  };
  h.clients.at(-1)!.emit('disconnected');
  await settle();
  assert.equal(h.link.online, false);

  // While the fan is off, the router hands its address to a different fan.
  h.owners['10.0.0.7'] = 'someotherdevice00001';
  const before = h.clients.length;
  await h.advance(10 * 60_000);
  assert.equal(h.clients.length, before, 'no attempts against the other fan');
});

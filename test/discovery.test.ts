import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { Discovery, parseAnnouncement } from '../src/discovery.js';

const UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
const FAKE = { ip: '192.0.2.10', gwId: 'fakedeviceid0000001', version: '3.3', productKey: 'fakeproductkey' };

function frame(body: Buffer): Buffer {
  const head = Buffer.alloc(20);
  Buffer.from('000055aa', 'hex').copy(head, 0);
  return Buffer.concat([head, body, Buffer.alloc(8)]);
}

function encrypted(obj: unknown, key: Buffer = UDP_KEY): Buffer {
  const c = crypto.createCipheriv('aes-128-ecb', key, null);
  return frame(Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]));
}

test('parses an encrypted 3.3 frame on 6667', () => {
  assert.deepEqual(parseAnnouncement(encrypted(FAKE), 6667), { id: FAKE.gwId, ip: FAKE.ip, version: '3.3' });
});

test('parses a plaintext frame on 6666', () => {
  const msg = frame(Buffer.from(JSON.stringify({ ...FAKE, version: '3.1' })));
  assert.deepEqual(parseAnnouncement(msg, 6666), { id: FAKE.gwId, ip: FAKE.ip, version: '3.1' });
});

test('garbage, truncated and wrong-key frames give null without throwing', () => {
  assert.equal(parseAnnouncement(Buffer.from('hello world, definitely not tuya at all'), 6667), null);
  assert.equal(parseAnnouncement(Buffer.alloc(0), 6667), null);
  assert.equal(parseAnnouncement(encrypted(FAKE).subarray(0, 25), 6667), null);
  assert.equal(parseAnnouncement(encrypted(FAKE).subarray(0, 40), 6667), null);
  const wrongKey = crypto.createHash('md5').update('some other key').digest();
  assert.equal(parseAnnouncement(encrypted(FAKE, wrongKey), 6667), null);
  assert.equal(parseAnnouncement(frame(Buffer.from('{"nope":1}')), 6666), null);
  const gcmish = Buffer.concat([Buffer.from('00006699', 'hex'), crypto.randomBytes(80)]);
  assert.equal(parseAnnouncement(gcmish, 6667), null);
  assert.equal(parseAnnouncement(undefined as unknown as Buffer, 6667), null);
});

test('discovery prefers the packet source address and emits seen', async () => {
  const ports = [47666, 47667];
  const d = new Discovery({ log: { info() {}, warn() {}, debug() {} }, ports });
  const seen: string[] = [];
  d.on('seen', (id: string) => seen.push(id));
  d.start();
  await new Promise((r) => setTimeout(r, 100));
  const sender = dgram.createSocket('udp4');
  await new Promise<void>((resolve) => sender.send(encrypted(FAKE), 47667, '127.0.0.1', () => resolve()));
  await new Promise((r) => setTimeout(r, 100));
  sender.close();
  d.stop();
  assert.deepEqual(seen, [FAKE.gwId]);
  assert.equal(d.lookup(FAKE.gwId)?.ip, '127.0.0.1');
  assert.equal(d.lookup(FAKE.gwId)?.version, '3.3');
});

test('discovery rebinds after a socket error and never throws', async () => {
  const created: FakeSocket[] = [];
  class FakeSocket extends EventEmitter {
    closed = false;
    bind() {
      return this; 
    }
    close() {
      this.closed = true; 
    }
  }
  const d = new Discovery({
    log: { info() {}, warn() {}, debug() {} },
    ports: [1],
    retryMs: 10,
    createSocket: () => {
      const s = new FakeSocket();
      created.push(s);
      return s as unknown as dgram.Socket;
    },
  });
  d.start();
  assert.equal(created.length, 1);
  created[0].emit('error', new Error('boom'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(created.length, 2);
  created[1].emit('close');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(created.length, 3);
  d.stop();
  created[2].emit('error', 'late');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(created.length, 3);
  assert.doesNotThrow(() => d.emit('error', new Error('stray')));
});

test('ownerOf reports the device most recently seen at an address', () => {
  let t = 1000;
  let socket: EventEmitter | undefined;
  const d = new Discovery({
    log: { info() {}, warn() {}, debug() {} },
    ports: [1],
    now: () => t,
    createSocket: () => {
      socket = new (class extends EventEmitter {
        bind() {
          return this;
        }
        close() {}
      })();
      return socket as unknown as dgram.Socket;
    },
  });
  d.start();
  const announce = (gwId: string, address: string) => socket!.emit('message', encrypted({ ...FAKE, gwId }), { address });

  assert.equal(d.ownerOf('192.0.2.50'), undefined);
  announce('fakedeviceid000000a', '192.0.2.50');
  assert.equal(d.ownerOf('192.0.2.50'), 'fakedeviceid000000a');

  // Device A goes quiet and the address is handed to device B.
  t += 60_000;
  announce('fakedeviceid000000b', '192.0.2.50');
  assert.equal(d.ownerOf('192.0.2.50'), 'fakedeviceid000000b');
  assert.equal(d.lookup('fakedeviceid000000a')?.ip, '192.0.2.50', 'the stale sighting is still remembered');
  assert.equal(d.ownerOf('192.0.2.99'), undefined);
  d.stop();
});

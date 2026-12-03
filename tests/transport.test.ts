// WebBluetoothTransport against a fake Web Bluetooth device.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaxUUIDs } from '../src/pax/protocol';
import { WebBluetoothTransport, type TransportEvent } from '../src/pax/transport';

const waitFor = (fn: () => void) => vi.waitFor(fn, { timeout: 2000, interval: 5 });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function fakeChar(uuid: string, props: Partial<BluetoothCharacteristicProperties> = {}) {
  return {
    uuid,
    properties: { read: false, write: false, writeWithoutResponse: false, notify: false, ...props },
    readValue: vi.fn(async () => new DataView(new TextEncoder().encode('ABCD1234').buffer)),
    writeValue: vi.fn(async () => {}),
    writeValueWithResponse: vi.fn(async (_d: ArrayBuffer) => {}),
    writeValueWithoutResponse: vi.fn(async (_d: ArrayBuffer) => {}),
    startNotifications: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}

function fakeDevice() {
  const chars = {
    read: fakeChar(PaxUUIDs.readChar, { read: true }),
    write: fakeChar(PaxUUIDs.writeChar, { write: true, writeWithoutResponse: true }),
    notify: fakeChar(PaxUUIDs.notifyChar, { notify: true }),
  };
  const byUuid = new Map<string, ReturnType<typeof fakeChar>>(Object.values(chars).map((c) => [c.uuid, c]));
  const info = { getCharacteristic: vi.fn(async (uuid: string) => fakeChar(uuid, { read: true })) };
  const pax = { getCharacteristic: vi.fn(async (uuid: string) => byUuid.get(uuid)!) };
  const listeners: (() => void)[] = [];
  let connectGate: Promise<void> | undefined;

  const gatt = {
    connected: false,
    connect: vi.fn(async () => {
      if (connectGate) await connectGate;
      gatt.connected = true;
      return server;
    }),
    disconnect: vi.fn(() => {
      const was = gatt.connected;
      gatt.connected = false;
      if (was) listeners.forEach((l) => l());
    }),
  };
  const server = {
    get connected() { return gatt.connected; },
    disconnect: () => gatt.disconnect(),
    getPrimaryService: vi.fn(async (uuid: string) => (uuid === PaxUUIDs.service ? pax : info)),
  };
  const device = {
    id: 'fake-1',
    name: 'PAX fake',
    gatt,
    addEventListener: (_t: string, l: () => void) => listeners.push(l),
    removeEventListener: vi.fn(),
  };
  return { device, gatt, chars, holdConnect: (p: Promise<void>) => { connectGate = p; } };
}

function setup(dev = fakeDevice()) {
  vi.stubGlobal('navigator', { bluetooth: { requestDevice: vi.fn(async () => dev.device) } });
  const t = new WebBluetoothTransport();
  const events: TransportEvent[] = [];
  t.onEvent = (e) => events.push(e);
  return { t, dev, events };
}

async function connected() {
  const s = setup();
  await s.t.requestAndConnect();
  await waitFor(() => expect(s.events.some((e) => e.type === 'notifyState')).toBe(true));
  return s;
}

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('WebBluetoothTransport writes', () => {
  it('uses acknowledged writes by default', async () => {
    const { t, dev } = await connected();
    await t.write(new Uint8Array(32));
    expect(dev.chars.write.writeValueWithResponse).toHaveBeenCalledTimes(1);
    expect(dev.chars.write.writeValueWithoutResponse).not.toHaveBeenCalled();
  });

  it('switches to unacknowledged writes for good when the browser rejects acknowledged ones', async () => {
    const { t, dev } = await connected();
    dev.chars.write.writeValueWithResponse.mockRejectedValue(new Error('NotSupported'));
    await t.write(new Uint8Array(32));
    expect(dev.chars.write.writeValueWithoutResponse).toHaveBeenCalledTimes(1);
    expect(storage.get('pax3web.noAck')).toBe('1');

    await t.write(new Uint8Array(32));
    expect(dev.chars.write.writeValueWithResponse).toHaveBeenCalledTimes(1);
    expect(dev.chars.write.writeValueWithoutResponse).toHaveBeenCalledTimes(2);
  });

  it('does not switch when the write failed because the link dropped', async () => {
    const { t, dev } = await connected();
    dev.chars.write.writeValueWithResponse.mockImplementation(async () => {
      dev.gatt.connected = false;
      throw new Error('GATT Server is disconnected');
    });
    await expect(t.write(new Uint8Array(32))).rejects.toThrow('disconnected');
    expect(dev.chars.write.writeValueWithoutResponse).not.toHaveBeenCalled();
    expect(storage.has('pax3web.noAck')).toBe(false);
  });

  it('does not remember the switch if the unacknowledged write fails too', async () => {
    const { t, dev } = await connected();
    dev.chars.write.writeValueWithResponse.mockRejectedValue(new Error('busy'));
    dev.chars.write.writeValueWithoutResponse.mockRejectedValue(new Error('busy'));
    await expect(t.write(new Uint8Array(32))).rejects.toThrow('busy');
    expect(storage.has('pax3web.noAck')).toBe(false);
  });
});

describe('WebBluetoothTransport connections', () => {
  it('closes a link that finishes opening after the attempt was abandoned', async () => {
    const dev = fakeDevice();
    const gate = deferred<void>();
    dev.holdConnect(gate.promise);
    const { t, events } = setup(dev);
    const done = t.requestAndConnect();
    await waitFor(() => expect(dev.gatt.connect).toHaveBeenCalled());
    t.abortConnection();
    gate.resolve();
    await done;
    expect(dev.gatt.connected).toBe(false);
    expect(events.some((e) => e.type === 'connected')).toBe(false);
  });

  it('reports the PAX UUID constants even when the browser reports uppercase ones', async () => {
    const dev = fakeDevice();
    for (const c of Object.values(dev.chars)) c.uuid = c.uuid.toUpperCase();
    const { t, events } = setup(dev);
    await t.requestAndConnect();
    await waitFor(() => expect(events.some((e) => e.type === 'read' && e.uuid === PaxUUIDs.readChar)).toBe(true));
    await t.write(new Uint8Array(32));
    expect(events).toContainEqual({ type: 'notifyState', uuid: PaxUUIDs.notifyChar, on: true });
    expect(events).toContainEqual({ type: 'write', uuid: PaxUUIDs.writeChar });
    const uuids = events.flatMap((e) => ('uuid' in e && e.uuid ? [e.uuid] : []));
    expect(uuids.every((u) => u === u.toLowerCase())).toBe(true);
  });

  it('keeps the link when a newer attempt on the same device is using it', async () => {
    const dev = fakeDevice();
    const gate = deferred<void>();
    dev.holdConnect(gate.promise);
    const { t, events } = setup(dev);
    const first = t.requestAndConnect();
    await waitFor(() => expect(dev.gatt.connect).toHaveBeenCalledTimes(1));
    const second = t.reconnect();
    gate.resolve();
    await Promise.all([first, second]);
    await waitFor(() => expect(events.some((e) => e.type === 'notifyState')).toBe(true));
    expect(dev.gatt.connected).toBe(true);
  });
});

// Pure BLE transport — the Web Bluetooth counterpart of BluetoothManager.swift.
// It reports raw events to a single listener (the controller) and never interprets data.

import { PaxError } from './crypto';
import { PaxUUIDs, uuidLabel } from './protocol';

export interface CharProps {
  read: boolean;
  write: boolean;
  writeWithoutResponse: boolean;
  notify: boolean;
}

export type TransportEvent =
  | { type: 'deviceSelected'; id: string; name: string }
  | { type: 'connected' }
  | { type: 'disconnected'; error?: string }
  | { type: 'connectFailed'; error: string }
  | { type: 'service'; uuid: string }
  | { type: 'characteristic'; uuid: string; props: CharProps }
  | { type: 'read'; uuid: string; data: Uint8Array }
  | { type: 'write'; uuid: string }
  | { type: 'error'; message: string; uuid?: string }
  | { type: 'notifyState'; uuid: string; on: boolean };

export interface PaxTransport {
  onEvent: (e: TransportEvent) => void;
  /** Whether a device was picked earlier in this page session (enables Reconnect). */
  readonly hasDevice: boolean;
  readonly deviceId: string | undefined;
  readonly deviceName: string | undefined;
  /** Shows the browser's device picker (must be called from a user gesture), then connects. */
  requestAndConnect(): Promise<void>;
  /** Connects again to the device picked earlier. */
  reconnect(): Promise<void>;
  disconnect(): void;
  /** Drops an active or pending connection without waiting for a disconnect event. */
  abortConnection(): void;
  write(data: Uint8Array): Promise<void>;
}


const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const ab = (u8: Uint8Array): ArrayBuffer => u8.slice().buffer as ArrayBuffer;
const dvBytes = (dv: DataView) => new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength).slice();

/** Longest a new connection waits for GATT ops left over from the previous one. */
const QUEUE_DRAIN_MS = 2000;

const NO_ACK_KEY = 'pax3web.noAck';
function loadNoAck(): boolean {
  try { return localStorage.getItem(NO_ACK_KEY) === '1'; } catch { return false; }
}
function saveNoAck(): void {
  try { localStorage.setItem(NO_ACK_KEY, '1'); } catch { /* ignore */ }
}

export function webBluetoothAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.bluetooth;
}

export class WebBluetoothTransport implements PaxTransport {
  onEvent: (e: TransportEvent) => void = () => {};

  private device?: BluetoothDevice;
  private readChar?: BluetoothRemoteGATTCharacteristic;
  private writeChar?: BluetoothRemoteGATTCharacteristic;
  private notifyChar?: BluetoothRemoteGATTCharacteristic;
  /** Whether the write characteristic supports write-without-response. */
  private writeNoResp = false;
  /**
   * Writes are acknowledged by default, like the official app (some stacks, e.g. Mac Chrome, drop
   * the link on unacknowledged writes). Bluefy/iOS can reject every acknowledged write, so after
   * the first rejection this browser switches to unacknowledged writes for good (approach from
   * spoole50/pax3-explorer).
   */
  private noAck = loadNoAck();

  /** Bumped on every connect/abort so callbacks from an old attempt are dropped. */
  private generation = 0;
  /** WebKit/Bluefy reject overlapping GATT operations, so every op is chained here. */
  private queue: Promise<unknown> = Promise.resolve();
  private readPending = false;
  private readAgain = false;
  /** True from connect until disconnect/abort; disconnect events outside it are ignored. */
  private active = false;

  get hasDevice() { return !!this.device; }
  get deviceId() { return this.device?.id; }
  get deviceName() { return this.device?.name ?? undefined; }

  async requestAndConnect(): Promise<void> {
    let device: BluetoothDevice;
    try {
      device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [PaxUUIDs.service] }, { namePrefix: 'PAX' }],
        optionalServices: [PaxUUIDs.service, PaxUUIDs.deviceInfoService],
      });
    } catch (e) {
      // User cancelled the picker (NotFoundError) or Bluetooth is unavailable.
      const name = e instanceof DOMException ? e.name : '';
      if (name === 'NotFoundError' || name === 'AbortError') {
        this.onEvent({ type: 'connectFailed', error: 'cancelled' });
      } else {
        this.onEvent({ type: 'connectFailed', error: errMsg(e) });
      }
      return;
    }
    if (this.device && this.device !== device) {
      this.device.removeEventListener('gattserverdisconnected', this.handleDisconnect);
    }
    this.device = device;
    device.addEventListener('gattserverdisconnected', this.handleDisconnect);
    this.onEvent({ type: 'deviceSelected', id: device.id, name: device.name ?? 'PAX' });
    await this.connectGatt();
  }

  async reconnect(): Promise<void> {
    if (!this.device) {
      this.onEvent({ type: 'connectFailed', error: 'No device selected yet' });
      return;
    }
    await this.connectGatt();
  }

  disconnect(): void {
    const gatt = this.device?.gatt;
    if (gatt?.connected) {
      gatt.disconnect(); // fires gattserverdisconnected → handleDisconnect
    } else {
      this.active = false;
      this.generation++;
      this.clearChars();
      // Aborts a gatt.connect() still in flight so it can't open a link nobody is using.
      try { gatt?.disconnect(); } catch { /* ignore */ }
      this.onEvent({ type: 'disconnected' });
    }
  }

  abortConnection(): void {
    this.active = false;
    this.generation++;
    this.clearChars();
    try { this.device?.gatt?.disconnect(); } catch { /* ignore */ }
  }

  async write(data: Uint8Array): Promise<void> {
    const wc = this.writeChar;
    if (!this.device?.gatt?.connected) throw new PaxError('notConnected', 'Not connected to device');
    if (!wc) throw new PaxError('missingCharacteristic', 'Missing characteristic: write');
    const gen = this.generation;
    await this.enqueue(async () => {
      const canNoAck = this.writeNoResp && !!wc.writeValueWithoutResponse;
      if (this.noAck && canNoAck) {
        await wc.writeValueWithoutResponse(ab(data));
        return;
      }
      try {
        if (wc.writeValueWithResponse) await wc.writeValueWithResponse(ab(data));
        else await wc.writeValue(ab(data));
      } catch (e) {
        // A write that failed because the link dropped (or a newer connection took over) says
        // nothing about whether this browser supports acknowledged writes, so don't switch.
        if (!canNoAck || gen !== this.generation || !this.device?.gatt?.connected) throw e;
        await wc.writeValueWithoutResponse(ab(data));
        // Remember the switch only once an unacknowledged write has actually gone through.
        this.noAck = true;
        saveNoAck();
      }
    }).then(
      () => { if (gen === this.generation) this.onEvent({ type: 'write', uuid: PaxUUIDs.writeChar }); },
      (e) => {
        if (gen === this.generation) this.onEvent({ type: 'error', message: errMsg(e), uuid: PaxUUIDs.writeChar });
        throw e;
      },
    );
  }

  // MARK: - Internals

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => {});
    return next;
  }

  private clearChars() {
    if (this.notifyChar) {
      this.notifyChar.removeEventListener('characteristicvaluechanged', this.handleNotify);
    }
    this.readChar = this.writeChar = this.notifyChar = undefined;
    this.writeNoResp = false;
    this.readPending = this.readAgain = false;
    // Don't start the next connection's ops while the last one's are still running (WebKit and
    // Bluefy reject overlapping GATT ops), but don't wait forever on one that never settles.
    this.queue = Promise.race([this.queue, new Promise((r) => setTimeout(r, QUEUE_DRAIN_MS))]);
  }

  private handleDisconnect = () => {
    if (!this.active) return; // a connection we already gave up on
    this.active = false;
    this.generation++;
    this.clearChars();
    this.onEvent({ type: 'disconnected' });
  };

  /** The notify value is only a "data ready" signal: read the data characteristic instead. */
  private handleNotify = () => {
    this.readData();
  };

  private readData() {
    const rc = this.readChar;
    if (!rc) return;
    if (this.readPending) {
      // Coalesce: one more read after the current one finishes.
      this.readAgain = true;
      return;
    }
    this.readPending = true;
    const gen = this.generation;
    this.enqueue(() => rc.readValue())
      .then(
        (dv) => { if (gen === this.generation) this.onEvent({ type: 'read', uuid: PaxUUIDs.readChar, data: dvBytes(dv) }); },
        (e) => { if (gen === this.generation) this.onEvent({ type: 'error', message: errMsg(e), uuid: PaxUUIDs.readChar }); },
      )
      .finally(() => {
        if (gen !== this.generation) return;
        this.readPending = false;
        if (this.readAgain) {
          this.readAgain = false;
          this.readData();
        }
      });
  }

  private async connectGatt(): Promise<void> {
    const device = this.device!;
    const gen = ++this.generation;
    this.clearChars();
    this.active = true;
    const stale = () => gen !== this.generation;

    let server: BluetoothRemoteGATTServer;
    try {
      server = await device.gatt!.connect();
    } catch (e) {
      if (!stale()) {
        this.active = false;
        this.onEvent({ type: 'connectFailed', error: errMsg(e) });
      }
      return;
    }
    if (stale()) {
      // The attempt was given up (cancel/timeout/switch) while connecting. Close the link it
      // opened, unless a newer attempt on the same device is using it.
      if (!this.active || this.device !== device) {
        try { server.disconnect(); } catch { /* ignore */ }
      }
      return;
    }
    this.onEvent({ type: 'connected' });

    // --- PAX service ---
    let paxService: BluetoothRemoteGATTService;
    try {
      paxService = await this.enqueue(() => server.getPrimaryService(PaxUUIDs.service));
    } catch (e) {
      if (!stale()) this.onEvent({ type: 'error', message: `PAX service not found: ${errMsg(e)}` });
      return;
    }
    if (stale()) return;
    this.onEvent({ type: 'service', uuid: PaxUUIDs.service });

    for (const uuid of [PaxUUIDs.readChar, PaxUUIDs.writeChar, PaxUUIDs.notifyChar]) {
      try {
        const ch = await this.enqueue(() => paxService.getCharacteristic(uuid));
        if (stale()) return;
        const props: CharProps = {
          read: ch.properties.read,
          write: ch.properties.write,
          writeWithoutResponse: ch.properties.writeWithoutResponse,
          notify: ch.properties.notify,
        };
        if (uuid === PaxUUIDs.readChar) this.readChar = ch;
        if (uuid === PaxUUIDs.writeChar) {
          this.writeChar = ch;
          this.writeNoResp = props.writeWithoutResponse;
        }
        if (uuid === PaxUUIDs.notifyChar) this.notifyChar = ch;
        this.onEvent({ type: 'characteristic', uuid, props });
      } catch (e) {
        if (!stale()) this.onEvent({ type: 'error', message: `${uuidLabel(uuid)} char missing: ${errMsg(e)}`, uuid });
      }
    }

    // --- Device Information (serial is needed for the key) ---
    await this.readDeviceInfo(server, stale);
    if (stale()) return;

    // --- Subscribe to notify ---
    const nc = this.notifyChar;
    if (nc) {
      try {
        nc.addEventListener('characteristicvaluechanged', this.handleNotify);
        await this.enqueue(() => nc.startNotifications());
        if (stale()) return;
        this.onEvent({ type: 'notifyState', uuid: PaxUUIDs.notifyChar, on: true });
      } catch (e) {
        if (!stale()) this.onEvent({ type: 'error', message: errMsg(e), uuid: PaxUUIDs.notifyChar });
        return;
      }
    }

    // Drain anything already queued on the read characteristic.
    this.readData();
  }

  private async readDeviceInfo(server: BluetoothRemoteGATTServer, stale: () => boolean) {
    let info: BluetoothRemoteGATTService;
    try {
      info = await this.enqueue(() => server.getPrimaryService(PaxUUIDs.deviceInfoService));
    } catch (e) {
      if (!stale()) {
        this.onEvent({
          type: 'error',
          message: `Device Information service unavailable: ${errMsg(e)}`,
          uuid: PaxUUIDs.serialNumberChar,
        });
      }
      return;
    }
    if (stale()) return;
    this.onEvent({ type: 'service', uuid: PaxUUIDs.deviceInfoService });

    // Model/firmware/manufacturer first (nice to have), serial last (gates readiness).
    const order = [
      PaxUUIDs.modelNumberChar,
      PaxUUIDs.firmwareRevChar,
      PaxUUIDs.manufacturerChar,
      PaxUUIDs.serialNumberChar,
    ];
    for (const uuid of order) {
      try {
        const dv = await this.enqueue(async () => {
          const ch = await info.getCharacteristic(uuid);
          return ch.readValue();
        });
        if (stale()) return;
        this.onEvent({ type: 'read', uuid, data: dvBytes(dv) });
      } catch (e) {
        if (stale()) return;
        // Only the serial matters; the controller decides what to do about it.
        this.onEvent({ type: 'error', message: errMsg(e), uuid });
      }
    }
  }
}

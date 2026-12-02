// A simulated PAX 3 — port of Debug/MockPaxTransport.swift.
// It emits the same event sequence the Web Bluetooth transport would for a real PAX 3 and
// speaks the real encrypted protocol: it derives the session key from its serial number,
// decrypts the app's commands and answers status requests with encrypted packets.
// Open the app with ?mock (or ?mock=<scenario>) to use it.

import { decodePacket, deriveKey, encryptBytes, PaxError, type SessionKey } from './crypto';
import {
  DynamicMode,
  HeatingState,
  MessageType,
  PaxUUIDs,
  parseDynamicMode,
  parseTemperature,
  type DynamicModeValue,
  type HeatingStateValue,
  type PaxPacket,
} from './protocol';
import type { CharProps, PaxTransport, TransportEvent } from './transport';

export const mockScenarios = [
  'normal', // connects and behaves like a healthy PAX 3
  'unreachable', // connect never completes
  'serialError', // reading the serial number fails (like a Web Bluetooth blocklist)
  'longName', // 39-character display name (packet longer than 32 bytes)
  'dropAfterReady', // drops the connection shortly after becoming ready
] as const;
export type MockScenario = (typeof mockScenarios)[number];

const props = (p: Partial<CharProps>): CharProps => ({
  read: false, write: false, writeWithoutResponse: false, notify: false, ...p,
});

export class MockTransport implements PaxTransport {
  static readonly deviceId = 'mock-pax-3';
  static readonly advertisedName = 'PAX 3 Mock';
  static readonly serial = 'ABCD1234';
  static readonly model = 'PAX 3';
  static readonly firmware = '1.0.0-mock';

  onEvent: (e: TransportEvent) => void = () => {};

  // Simulated device state
  battery = 76;
  actualTempC = 25;
  setPointC = 193;
  dynamicMode: DynamicModeValue = DynamicMode.standard;
  heatingState: HeatingStateValue = HeatingState.standby;
  isLocked = false;
  displayName: string;
  brightnessRaw = 128;
  hapticRaw = 128;
  uiMode = 0;
  colorTheme = new Uint8Array(32);

  /** Every command the app sent, decrypted. Tests inspect this. */
  readonly receivedCommands: PaxPacket[] = [];

  private picked = false;
  private connected = false;
  private handshakeDone = false;
  private generation = 0;
  private keyPromise: Promise<SessionKey>;

  constructor(
    readonly scenario: MockScenario = 'normal',
    /** Delay in ms before each simulated Bluetooth event. */
    public latency = 60,
  ) {
    this.displayName = scenario === 'longName' ? 'Living Room PAX 3 With A Very Long Name' : 'My PAX';
    this.keyPromise = deriveKey(MockTransport.serial);
  }

  get hasDevice() { return this.picked; }
  get deviceId() { return this.picked ? MockTransport.deviceId : undefined; }
  get deviceName() { return this.picked ? MockTransport.advertisedName : undefined; }

  async requestAndConnect(): Promise<void> {
    this.picked = true;
    this.emit({ type: 'deviceSelected', id: MockTransport.deviceId, name: MockTransport.advertisedName });
    this.connect();
  }

  async reconnect(): Promise<void> {
    if (!this.picked) {
      this.emit({ type: 'connectFailed', error: 'No device selected yet' });
      return;
    }
    this.connect();
  }

  disconnect(): void {
    if (!this.connected) return;
    this.generation++;
    this.after(() => {
      this.connected = false;
      this.handshakeDone = false;
      this.emit({ type: 'disconnected' });
    });
  }

  abortConnection(): void {
    this.generation++;
    this.connected = false;
    this.handshakeDone = false;
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.connected || !this.handshakeDone) throw new PaxError('notConnected', 'Not connected to device');
    // A real PAX silently ignores commands it can't decrypt (wrong key).
    const decoded = await decodePacket(data, await this.keyPromise).catch(() => undefined);
    if (!decoded) return;
    const { packet } = decoded;
    this.receivedCommands.push(packet);
    const gen = this.generation;
    this.after(() => {
      if (gen !== this.generation) return;
      this.emit({ type: 'write', uuid: PaxUUIDs.writeChar });
      this.handle(packet);
    });
  }

  /** Simulates the PAX going out of range or turning off. */
  simulateUnexpectedDisconnect() {
    if (!this.connected) return;
    this.generation++;
    this.connected = false;
    this.handshakeDone = false;
    this.emit({ type: 'disconnected', error: 'The connection has timed out unexpectedly.' });
  }

  // MARK: - Handshake

  private connect() {
    const gen = ++this.generation;
    this.connected = true;
    this.handshakeDone = false;
    if (this.scenario === 'unreachable') return; // like a PAX that's off: no callback, ever

    const enc = new TextEncoder();
    const steps: (() => void)[] = [
      () => this.emit({ type: 'connected' }),
      () => {
        this.emit({ type: 'service', uuid: PaxUUIDs.service });
        this.emit({ type: 'characteristic', uuid: PaxUUIDs.readChar, props: props({ read: true }) });
        this.emit({ type: 'characteristic', uuid: PaxUUIDs.writeChar, props: props({ write: true }) });
        this.emit({ type: 'characteristic', uuid: PaxUUIDs.notifyChar, props: props({ notify: true }) });
      },
      () => {
        this.emit({ type: 'service', uuid: PaxUUIDs.deviceInfoService });
        this.emit({ type: 'read', uuid: PaxUUIDs.modelNumberChar, data: enc.encode(MockTransport.model) });
        this.emit({ type: 'read', uuid: PaxUUIDs.firmwareRevChar, data: enc.encode(MockTransport.firmware) });
        this.emit({ type: 'read', uuid: PaxUUIDs.manufacturerChar, data: enc.encode('Mock') });
        if (this.scenario === 'serialError') {
          this.emit({
            type: 'error',
            message: "GATT operation blocked: 'reads' blocklisted",
            uuid: PaxUUIDs.serialNumberChar,
          });
        } else {
          this.emit({ type: 'read', uuid: PaxUUIDs.serialNumberChar, data: enc.encode(MockTransport.serial) });
        }
      },
      () => {
        this.handshakeDone = true;
        this.emit({ type: 'notifyState', uuid: PaxUUIDs.notifyChar, on: true });
        if (this.scenario === 'dropAfterReady') {
          const dropGen = this.generation;
          this.after(() => {
            if (dropGen === this.generation) this.simulateUnexpectedDisconnect();
          }, 1500);
        }
      },
    ];
    steps.forEach((step, i) => {
      this.after(() => {
        if (gen === this.generation) step();
      }, this.latency * (i + 1));
    });
  }

  // MARK: - Command handling

  private handle(packet: PaxPacket) {
    switch (packet.type) {
      case MessageType.heaterSetPoint: {
        const t = parseTemperature(packet.payload);
        if (t !== undefined) {
          this.setPointC = t;
          this.heatingState = this.actualTempC < t ? HeatingState.heating : HeatingState.ready;
          void this.send(MessageType.heaterSetPoint);
        }
        break;
      }
      case MessageType.dynamicMode: {
        const m = parseDynamicMode(packet.payload);
        if (m !== undefined) {
          this.dynamicMode = m;
          void this.send(MessageType.dynamicMode);
        }
        break;
      }
      case MessageType.brightness:
        if (packet.payload.length >= 1) this.brightnessRaw = packet.payload[0];
        break;
      case MessageType.hapticMode:
        if (packet.payload.length >= 1) this.hapticRaw = packet.payload[0];
        break;
      case MessageType.uiMode:
        if (packet.payload.length >= 1) this.uiMode = packet.payload[0];
        break;
      case MessageType.colorTheme:
        if (packet.payload.length >= 33 && packet.payload[0] === 4) {
          this.colorTheme = packet.payload.slice(1, 33);
          this.uiMode = 1; // assumed: picking a theme switches the LEDs to it
        }
        break;
      case MessageType.displayName: {
        const len = packet.payload[0] ?? 0;
        if (len > 0 && packet.payload.length >= 1 + len) {
          this.displayName = new TextDecoder().decode(packet.payload.subarray(1, 1 + len));
        }
        break;
      }
      case MessageType.statusUpdate: {
        this.stepHeater();
        if (packet.payload.length < 8) return;
        const bits = new DataView(packet.payload.buffer, packet.payload.byteOffset, 8).getBigUint64(0, true);
        for (let bit = 0; bit < 64; bit++) {
          if (bits & (1n << BigInt(bit))) void this.send(bit);
        }
        break;
      }
    }
  }

  /** Moves the oven 60 °C closer to the set point on every status request. */
  private stepHeater() {
    if (this.heatingState !== HeatingState.heating) return;
    this.actualTempC = Math.min(this.setPointC, this.actualTempC + 60);
    if (this.actualTempC >= this.setPointC) this.heatingState = HeatingState.ready;
  }

  private payload(type: number): Uint8Array | undefined {
    const temp = (c: number) => {
      const raw = Math.round(c * 10);
      return Uint8Array.of(raw & 0xff, raw >> 8);
    };
    switch (type) {
      case MessageType.actualTemp: return temp(this.actualTempC);
      case MessageType.heaterSetPoint: return temp(this.setPointC);
      case MessageType.currentTargetTemp: return temp(this.setPointC);
      case MessageType.battery: return Uint8Array.of(this.battery);
      case MessageType.chargeStatus: return Uint8Array.of(0);
      case MessageType.heatingState: return Uint8Array.of(this.heatingState);
      case MessageType.lockStatus: return Uint8Array.of(this.isLocked ? 1 : 0);
      case MessageType.dynamicMode: return Uint8Array.of(this.dynamicMode);
      case MessageType.brightness: return Uint8Array.of(this.brightnessRaw, 0);
      case MessageType.hapticMode: return Uint8Array.of(this.hapticRaw);
      case MessageType.uiMode: return Uint8Array.of(this.uiMode);
      case MessageType.colorTheme: {
        const out = new Uint8Array(33);
        out[0] = 4;
        out.set(this.colorTheme, 1);
        return out;
      }
      case MessageType.displayName: {
        const bytes = new TextEncoder().encode(this.displayName);
        const out = new Uint8Array(1 + bytes.length);
        out[0] = bytes.length;
        out.set(bytes, 1);
        return out;
      }
      default: return undefined;
    }
  }

  /** Encrypts one attribute and delivers it as a read of the PAX read characteristic. */
  private async send(type: number) {
    const body = this.payload(type);
    if (!body) return;
    const plain = new Uint8Array(Math.ceil((1 + body.length) / 16) * 16); // padded like a real PAX
    plain[0] = type;
    plain.set(body, 1);
    const gen = this.generation;
    const wire = await encryptBytes(plain, await this.keyPromise);
    this.after(() => {
      if (gen === this.generation) this.emit({ type: 'read', uuid: PaxUUIDs.readChar, data: wire });
    });
  }

  private emit(e: TransportEvent) {
    this.onEvent(e);
  }

  private after(fn: () => void, delay = this.latency) {
    setTimeout(fn, delay);
  }
}

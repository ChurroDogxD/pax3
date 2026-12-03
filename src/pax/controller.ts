// Connection state machine + device state — port of PaxDeviceViewModel.swift.
//
// Differences from the iOS app, all forced by the web platform:
//  • No scan list: the browser's own device picker replaces ScanView.
//  • The serial-number read (0x2A25) may be blocked by Web Bluetooth's GATT blocklist, so the
//    user can type the serial instead; it is remembered per device in localStorage.
//  • Crypto is async (WebCrypto), so received packets are decoded through an ordered chain.

import {
  decodePacket,
  deriveKey,
  encodePacket,
  normalizeSerial,
  PaxError,
  type SessionKey,
} from './crypto';
import {
  coreStatusAttributes,
  MAX_TEMP_C,
  MessageType,
  MIN_TEMP_C,
  normalizeUuid,
  parseBattery,
  parseDisplayName,
  parseDynamicMode,
  parseHeatingState,
  parseLock,
  parseTemperature,
  PaxUUIDs,
  setDynamicMode as buildSetDynamicMode,
  setTemperature as buildSetTemperature,
  statusRequest,
  settingsAttributes,
  setBrightness as buildSetBrightness,
  setHaptics as buildSetHaptics,
  setUiMode,
  setColorTheme as buildSetColorTheme,
  setDisplayName as buildSetDisplayName,
  parseBrightness,
  parseHaptics,
  parseColorTheme,
  colorThemes,
  type ColorTheme,
  toHex,
  type DynamicModeValue,
  type HeatingStateValue,
  type PaxPacket,
} from './protocol';
import type { PaxTransport, TransportEvent } from './transport';

export type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'discovering' }
  | { kind: 'awaitingSerial' }
  | { kind: 'needSerial' }
  | { kind: 'ready' }
  | { kind: 'disconnecting' }
  | { kind: 'error'; message: string };

export function connectionLabel(s: ConnectionState): string {
  switch (s.kind) {
    case 'idle': return 'Not connected';
    case 'connecting': return 'Connecting…';
    case 'discovering': return 'Discovering services…';
    case 'awaitingSerial': return 'Reading serial number…';
    case 'needSerial': return 'Serial number needed';
    case 'ready': return 'Connected';
    case 'disconnecting': return 'Disconnecting…';
    case 'error': return `Error: ${s.message}`;
  }
}

export interface DeviceState {
  connection: ConnectionState;
  deviceName?: string;
  batteryLevel?: number;
  actualTempC?: number;
  targetTempC?: number;
  currentTargetTempC?: number;
  heatingState?: HeatingStateValue;
  isCharging?: boolean;
  dynamicMode?: DynamicModeValue;
  isLocked?: boolean;
  displayName?: string;
  /** LED brightness, 0–100 %. */
  brightness?: number;
  /** Haptic strength, 0–100 %. */
  haptics?: number;
  /** 0 = stock LEDs, 1 = custom color theme. */
  uiMode?: number;
  /** The 32 color-theme bytes the device reports. */
  colorTheme?: Uint8Array;
  serialNumber?: string;
  serialFromUser: boolean;
  firmwareRevision?: string;
  modelNumber?: string;
  /** Slider value; only follows the device when its set point actually changes. */
  customTargetTempC: number;
  paxServiceConfirmed: boolean;
  paxCharReadFound: boolean;
  paxCharWriteFound: boolean;
  paxCharNotifyFound: boolean;
  paxCharNotifying: boolean;
  /** Packets keep failing to decode: the serial (and so the key) is probably wrong. */
  serialSuspect: boolean;
  canReconnect: boolean;
}

export interface SerialStore {
  get(deviceId: string): string | undefined;
  set(deviceId: string, serial: string): void;
  remove(deviceId: string): void;
}

export const localSerialStore: SerialStore = {
  get: (id) => {
    try { return localStorage.getItem(`pax3web.serial.${id}`) ?? undefined; } catch { return undefined; }
  },
  set: (id, serial) => {
    try { localStorage.setItem(`pax3web.serial.${id}`, serial); } catch { /* private mode */ }
  },
  remove: (id) => {
    try { localStorage.removeItem(`pax3web.serial.${id}`); } catch { /* ignore */ }
  },
};

export const memorySerialStore = (): SerialStore => {
  const m = new Map<string, string>();
  return { get: (id) => m.get(id), set: (id, s) => void m.set(id, s), remove: (id) => void m.delete(id) };
};

export function isValidSerial(s: string): boolean {
  return /^[A-Z0-9]{4,16}$/.test(normalizeSerial(s));
}

export interface ControllerOptions {
  handshakeTimeoutMs?: number;
  pollIntervalMs?: number;
  serialStore?: SerialStore;
}

type Command = () => Promise<void>;

export class PaxController {
  private _state: DeviceState = PaxController.emptyState();
  private listeners = new Set<() => void>();
  private notifyScheduled = false;

  private sessionKey?: SessionKey;
  private serialReady = false;
  private pending: Command[] = [];
  private pollTimer?: ReturnType<typeof setInterval>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private failureReason?: string;
  private paused = false;
  /** Received packets are decoded in arrival order. */
  private rxChain: Promise<void> = Promise.resolve();
  /** Bumped whenever the session key is dropped so in-flight decodes are discarded. */
  private keyGeneration = 0;
  private decodedOk = 0;
  private decodedUnknown = 0;
  /** Status polls sent since the key was set without a single packet decoding. */
  private silentPolls = 0;

  private readonly handshakeTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly serialStore: SerialStore;

  constructor(private readonly transport: PaxTransport, opts: ControllerOptions = {}) {
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 15000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 3000;
    this.serialStore = opts.serialStore ?? localSerialStore;
    transport.onEvent = (e) => this.handleEvent(e);
  }

  static emptyState(): DeviceState {
    return {
      connection: { kind: 'idle' },
      serialFromUser: false,
      customTargetTempC: 193,
      paxServiceConfirmed: false,
      paxCharReadFound: false,
      paxCharWriteFound: false,
      paxCharNotifyFound: false,
      paxCharNotifying: false,
      serialSuspect: false,
      canReconnect: false,
    };
  }

  get state(): Readonly<DeviceState> { return this._state; }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // MARK: - Public commands

  /** Opens the browser's device picker. Must be called from a click/tap handler. */
  async connect(): Promise<void> {
    if (this.isBusy()) return;
    this.failureReason = undefined;
    this.set({ connection: { kind: 'connecting' } });
    await this.transport.requestAndConnect();
  }

  async reconnect(): Promise<void> {
    if (this.isBusy() || !this.transport.hasDevice) return;
    this.failureReason = undefined;
    this.set({ connection: { kind: 'connecting' } });
    this.startHandshakeTimer();
    await this.transport.reconnect();
  }

  disconnect(): void {
    this.set({ connection: { kind: 'disconnecting' } });
    this.transport.disconnect();
  }

  /** Cancels a connection attempt in progress. */
  cancel(): void {
    this.stopHandshakeTimer();
    this.stopPolling();
    this.transport.abortConnection();
    this.resetDeviceState();
    this.set({ connection: { kind: 'idle' } });
  }

  /** Drops the current device and opens the picker. Must be called from a click/tap handler. */
  async switchDevice(): Promise<void> {
    this.cancel();
    await this.connect();
  }

  /** Uses a serial number typed by the user (when the device's serial can't be read). */
  async submitSerial(serial: string): Promise<boolean> {
    const s = normalizeSerial(serial);
    if (!isValidSerial(s)) return false;
    const id = this.transport.deviceId;
    if (id) this.serialStore.set(id, s);
    this.set({ serialFromUser: true, serialSuspect: false });
    this.decodedOk = this.decodedUnknown = this.silentPolls = 0;
    await this.useSerial(s);
    return true;
  }

  /** Forgets the remembered serial (e.g. it was wrong) and asks for it again. */
  forgetSerial(): void {
    const id = this.transport.deviceId;
    if (id) this.serialStore.remove(id);
    if (this._state.connection.kind === 'ready' || this._state.connection.kind === 'needSerial') {
      this.stopPolling();
      this.dropKey();
      this.set({ serialNumber: undefined, serialFromUser: false, serialSuspect: false, connection: { kind: 'needSerial' } });
    }
  }

  /** Asks for the LED/haptics settings (done on connect and after each change, not every poll). */
  requestSettings(): void {
    this.enqueue(async () => {
      await this.sendPacket(statusRequest(settingsAttributes));
    });
  }

  setBrightness(percent: number): void {
    this.set({ brightness: Math.round(percent) });
    this.sendThenRead(buildSetBrightness(percent), [MessageType.brightness]);
  }

  setHaptics(percent: number): void {
    this.set({ haptics: Math.round(percent) });
    this.sendThenRead(buildSetHaptics(percent), [MessageType.hapticMode]);
  }

  setColorTheme(id: ColorTheme['id']): void {
    const theme = colorThemes.find((t) => t.id === id);
    if (!theme) return;
    if (theme.bytes) {
      this.set({ uiMode: 1, colorTheme: theme.bytes });
      this.sendThenRead(buildSetColorTheme(theme.bytes), [MessageType.colorTheme, MessageType.uiMode]);
    } else {
      this.set({ uiMode: 0 });
      this.sendThenRead(setUiMode(0), [MessageType.colorTheme, MessageType.uiMode]);
    }
  }

  setDisplayName(name: string): void {
    const packet = buildSetDisplayName(name);
    const sent = new TextDecoder().decode(packet.payload.subarray(1));
    if (!sent) return;
    this.set({ displayName: sent });
    this.sendThenRead(packet, [MessageType.displayName]);
  }

  /** Sends a setting, then reads it back so the UI shows what the device accepted. */
  private sendThenRead(packet: PaxPacket, readBack: number[]): void {
    this.enqueue(async () => {
      await this.sendPacket(packet);
      await this.sendPacket(statusRequest(readBack));
    });
  }

  requestFullStatus(): void {
    this.enqueue(async () => {
      if (this.decodedOk === 0 && ++this.silentPolls >= 4) this.markSerialSuspect();
      await this.sendPacket(statusRequest(coreStatusAttributes));
    });
  }

  setTemperature(celsius: number): void {
    const c = Math.round(Math.min(MAX_TEMP_C, Math.max(MIN_TEMP_C, celsius)));
    this.set({ customTargetTempC: c });
    this.enqueue(async () => {
      await this.sendPacket(buildSetTemperature(c));
    });
  }

  setCustomTarget(celsius: number): void {
    this.set({ customTargetTempC: celsius });
  }

  setDynamicMode(mode: DynamicModeValue): void {
    this.enqueue(async () => {
      await this.sendPacket(buildSetDynamicMode(mode));
      this.set({ dynamicMode: mode });
    });
  }

  /** Stops polling while the page is hidden; resumes (with an immediate refresh) when shown. */
  setVisible(visible: boolean): void {
    this.paused = !visible;
    if (this._state.connection.kind !== 'ready') return;
    if (visible) {
      this.requestFullStatus();
      this.startPolling();
    } else {
      this.stopPolling();
    }
  }

  // MARK: - Internals

  private isBusy(): boolean {
    const k = this._state.connection.kind;
    return k === 'connecting' || k === 'discovering' || k === 'awaitingSerial' || k === 'ready';
  }

  private async sendPacket(packet: PaxPacket): Promise<void> {
    const key = this.sessionKey;
    if (!key) throw new PaxError('notConnected', 'Not connected to device');
    const data = await encodePacket(packet, key);
    await this.transport.write(data);
  }

  private enqueue(cmd: Command): void {
    if (this._state.connection.kind === 'ready') {
      cmd().catch((e) => console.error('PAX command failed:', e));
    } else {
      this.pending.push(cmd);
    }
  }

  private flushPending(): void {
    const cmds = this.pending;
    this.pending = [];
    for (const cmd of cmds) {
      cmd().catch((e) => console.error('PAX command failed:', e));
    }
  }

  private startHandshakeTimer(): void {
    this.stopHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      const k = this._state.connection.kind;
      if (k === 'ready' || k === 'needSerial') return;
      this.failHandshake("Couldn't reach the PAX. Make sure it's on, nearby and not connected to another phone.");
    }, this.handshakeTimeoutMs);
  }

  private stopHandshakeTimer(): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
  }

  private failHandshake(message: string): void {
    this.stopHandshakeTimer();
    this.stopPolling();
    this.failureReason = message;
    this.transport.abortConnection();
    this.resetDeviceState();
    this.set({ connection: { kind: 'error', message } });
  }

  private startPolling(): void {
    this.stopPolling();
    if (this.paused) return;
    this.pollTimer = setInterval(() => this.requestFullStatus(), this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private checkReady(): void {
    const s = this._state;
    if (!s.paxServiceConfirmed || !this.serialReady) return;
    if (s.connection.kind === 'ready') return;
    this.stopHandshakeTimer();
    this.set({ connection: { kind: 'ready' } });
    this.flushPending();
    this.requestFullStatus();
    this.requestSettings();
    this.startPolling();
  }

  private dropKey(): void {
    this.sessionKey = undefined;
    this.serialReady = false;
    this.keyGeneration++;
  }

  private resetDeviceState(): void {
    this.dropKey();
    this.pending = [];
    this.decodedOk = this.decodedUnknown = this.silentPolls = 0;
    const keep = { customTargetTempC: this._state.customTargetTempC };
    this._state = {
      ...PaxController.emptyState(),
      ...keep,
      connection: this._state.connection,
      deviceName: this.transport.deviceName,
      canReconnect: this.transport.hasDevice,
    };
    this.changed();
  }

  private async useSerial(serial: string): Promise<void> {
    const gen = this.keyGeneration;
    try {
      const key = await deriveKey(serial);
      if (gen !== this.keyGeneration) return;
      this.sessionKey = key;
      this.serialReady = true;
      this.set({ serialNumber: serial });
      if (this._state.connection.kind === 'needSerial') {
        this.set({ connection: { kind: this._state.paxServiceConfirmed ? 'awaitingSerial' : 'discovering' } });
        // The timeout was paused while waiting for the user; the rest of the handshake still needs one.
        this.startHandshakeTimer();
      }
      this.checkReady();
    } catch (e) {
      this.failHandshake(`Key derivation failed: ${errText(e)}`);
    }
  }

  /** The serial read failed (blocklisted or error): use the saved one or ask the user. */
  private serialUnavailable(): void {
    const id = this.transport.deviceId;
    const saved = id ? this.serialStore.get(id) : undefined;
    if (saved) {
      this.set({ serialFromUser: true });
      void this.useSerial(saved);
      return;
    }
    this.stopHandshakeTimer();
    this.set({ connection: { kind: 'needSerial' } });
  }

  private handlePacket(data: Uint8Array): void {
    const key = this.sessionKey;
    if (!key || data.length <= 16) return;
    const gen = this.keyGeneration;
    this.rxChain = this.rxChain.then(async () => {
      if (gen !== this.keyGeneration) return;
      // Normally one read = one packet ([ciphertext][16-byte IV]), possibly longer than 32
      // bytes. If that doesn't decode to a known type and the read is a multiple of 32 bytes,
      // fall back to treating it as concatenated 32-byte packets.
      if (data.length > 32 && data.length % 32 === 0) {
        const whole = await decodePacket(data, key).catch(() => undefined);
        if (!whole) {
          for (let off = 0; off + 32 <= data.length; off += 32) {
            await this.decodeChunk(data.subarray(off, off + 32), key, gen);
          }
          return;
        }
      }
      await this.decodeChunk(data, key, gen);
    });
  }

  private async decodeChunk(chunk: Uint8Array, key: SessionKey, gen: number): Promise<void> {
    try {
      const { packet } = await decodePacket(chunk, key);
      if (gen !== this.keyGeneration) return;
      this.decodedOk++;
      if (this._state.serialSuspect && this.decodedOk > this.decodedUnknown) this.set({ serialSuspect: false });
      this.applyPacket(packet);
    } catch (e) {
      if (gen !== this.keyGeneration) return;
      if (e instanceof PaxError && e.kind === 'unknownMessageType') {
        this.decodedUnknown++;
        if (this.decodedUnknown >= 8 && this.decodedOk < this.decodedUnknown) this.markSerialSuspect();
      }
    }
  }

  private markSerialSuspect(): void {
    if (this._state.serialSuspect) return;
    this.set({ serialSuspect: true });
  }

  private applyPacket(p: PaxPacket): void {
    switch (p.type) {
      case MessageType.actualTemp:
        this.set({ actualTempC: parseTemperature(p.payload) });
        break;
      case MessageType.heaterSetPoint: {
        const previous = this._state.targetTempC;
        const t = parseTemperature(p.payload);
        const patch: Partial<DeviceState> = { targetTempC: t };
        // Only move the slider when the device's set point actually changes; every poll
        // repeats it, and syncing on each one would undo the user's pick before they tap Set.
        if (t !== undefined && t !== previous) {
          patch.customTargetTempC = Math.min(MAX_TEMP_C, Math.max(MIN_TEMP_C, Math.round(t)));
        }
        this.set(patch);
        break;
      }
      case MessageType.battery:
        this.set({ batteryLevel: parseBattery(p.payload) });
        break;
      case MessageType.chargeStatus:
        this.set({ isCharging: p.payload.length >= 1 && p.payload[0] !== 0 });
        break;
      case MessageType.heatingState:
        this.set({ heatingState: parseHeatingState(p.payload) });
        break;
      case MessageType.lockStatus:
        this.set({ isLocked: parseLock(p.payload) });
        break;
      case MessageType.dynamicMode:
        this.set({ dynamicMode: parseDynamicMode(p.payload) });
        break;
      case MessageType.currentTargetTemp:
        this.set({ currentTargetTempC: parseTemperature(p.payload) });
        break;
      case MessageType.brightness:
        this.set({ brightness: parseBrightness(p.payload) });
        break;
      case MessageType.hapticMode:
        this.set({ haptics: parseHaptics(p.payload) });
        break;
      case MessageType.uiMode:
        if (p.payload.length >= 1) this.set({ uiMode: p.payload[0] });
        break;
      case MessageType.colorTheme: {
        const theme = parseColorTheme(p.payload);
        if (theme) this.set({ colorTheme: theme });
        break;
      }
      case MessageType.displayName: {
        const name = parseDisplayName(p.payload);
        if (name !== undefined) this.set({ displayName: name });
        break;
      }
    }
  }

  // MARK: - Transport events (BluetoothManagerDelegate equivalent)

  private handleEvent(ev: TransportEvent): void {
    // Every UUID comparison below expects the lowercase 128-bit constants from PaxUUIDs.
    const e: TransportEvent = 'uuid' in ev && ev.uuid !== undefined ? { ...ev, uuid: normalizeUuid(ev.uuid) } : ev;
    switch (e.type) {
      case 'deviceSelected':
        this.set({ deviceName: e.name, canReconnect: true });
        this.startHandshakeTimer();
        break;

      case 'connected':
        this.set({ connection: { kind: 'discovering' } });
        break;

      case 'connectFailed':
        this.stopHandshakeTimer();
        this.transport.abortConnection();
        this.pending = [];
        if (e.error === 'cancelled') {
          this.set({ connection: { kind: 'idle' } });
        } else {
          this.set({ connection: { kind: 'error', message: e.error } });
        }
        break;

      case 'disconnected': {
        this.stopPolling();
        this.stopHandshakeTimer();
        this.resetDeviceState();
        const connection: ConnectionState = this.failureReason
          ? { kind: 'error', message: this.failureReason }
          : e.error
            ? { kind: 'error', message: `Disconnected: ${e.error}` }
            : this._state.connection.kind === 'disconnecting'
              ? { kind: 'idle' }
              : { kind: 'error', message: 'The PAX disconnected.' };
        this.set({ connection });
        break;
      }

      case 'characteristic': {
        if (e.uuid === PaxUUIDs.readChar) this.set({ paxCharReadFound: true });
        if (e.uuid === PaxUUIDs.writeChar) this.set({ paxCharWriteFound: true });
        if (e.uuid === PaxUUIDs.notifyChar) this.set({ paxCharNotifyFound: true });
        break;
      }

      case 'read':
        this.handleRead(e.uuid, e.data);
        break;

      case 'error': {
        const k = this._state.connection.kind;
        const handshaking = k === 'connecting' || k === 'discovering' || k === 'awaitingSerial' || k === 'needSerial';
        if (e.uuid === PaxUUIDs.serialNumberChar) {
          if (handshaking && k !== 'needSerial') this.serialUnavailable();
        } else if (handshaking && (e.uuid === undefined || e.uuid === PaxUUIDs.notifyChar)) {
          // Failing to find the service or subscribe means we can never become ready.
          this.failHandshake(e.message);
        }
        break;
      }

      case 'notifyState':
        if (e.uuid !== PaxUUIDs.notifyChar) break;
        this.set({ paxCharNotifying: e.on });
        if (e.on) {
          const s = this._state;
          const confirmed = s.paxCharReadFound && s.paxCharWriteFound && s.paxCharNotifyFound;
          this.set({ paxServiceConfirmed: confirmed });
          if (this._state.connection.kind === 'discovering') {
            this.set({ connection: { kind: this.serialReady ? 'discovering' : 'awaitingSerial' } });
          }
          this.checkReady();
        }
        break;
    }
  }

  private handleRead(uuid: string, data: Uint8Array): void {
    const text = () => new TextDecoder().decode(data).replace(/\0+$/, '').trim() || toHex(data);
    switch (uuid) {
      case PaxUUIDs.serialNumberChar: {
        // An empty or non-text serial can't produce the right key: ask the user instead.
        const serial = normalizeSerial(new TextDecoder().decode(data).replace(/\0+$/, ''));
        if (!serial || /[^\x20-\x7e]/.test(serial)) {
          const k = this._state.connection.kind;
          if (k === 'connecting' || k === 'discovering' || k === 'awaitingSerial') this.serialUnavailable();
          break;
        }
        const id = this.transport.deviceId;
        if (id) this.serialStore.set(id, serial);
        this.set({ serialFromUser: false });
        void this.useSerial(serial);
        break;
      }
      case PaxUUIDs.modelNumberChar:
        this.set({ modelNumber: text() });
        break;
      case PaxUUIDs.firmwareRevChar:
        this.set({ firmwareRevision: text() });
        break;
      case PaxUUIDs.readChar:
        this.handlePacket(data);
        break;
    }
  }

  // MARK: - State plumbing

  private set(patch: Partial<DeviceState>): void {
    this._state = { ...this._state, ...patch };
    this.changed();
  }

  private changed(): void {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    queueMicrotask(() => {
      this.notifyScheduled = false;
      for (const fn of this.listeners) fn();
    });
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

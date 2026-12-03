// PAX 3 BLE protocol — ported from PaxProtocol.swift in LeeRodney/pax3-controller.
// Sources: https://blraaz.me/reverse-engineering/2021/08/29/bluetooth-reverse-engineering.html
// and https://github.com/tristanseifert/pax-controller-test

// MARK: - BLE UUIDs (Web Bluetooth wants lowercase full UUIDs or 16-bit numbers)

export const PaxUUIDs = {
  service: '8e320200-64d2-11e6-bdf4-0800200c9a66',
  readChar: '8e320201-64d2-11e6-bdf4-0800200c9a66',
  writeChar: '8e320202-64d2-11e6-bdf4-0800200c9a66',
  notifyChar: '8e320203-64d2-11e6-bdf4-0800200c9a66',

  deviceInfoService: '0000180a-0000-1000-8000-00805f9b34fb',
  serialNumberChar: '00002a25-0000-1000-8000-00805f9b34fb',
  modelNumberChar: '00002a24-0000-1000-8000-00805f9b34fb',
  firmwareRevChar: '00002a26-0000-1000-8000-00805f9b34fb',
  manufacturerChar: '00002a29-0000-1000-8000-00805f9b34fb',
} as const;

/**
 * Canonical form for comparing UUIDs: lowercase 128-bit, as Chrome reports them. Browsers built
 * on iOS CoreBluetooth (e.g. Bluefy) can report uppercase, and some stacks use 16/32-bit short forms.
 */
export function normalizeUuid(uuid: string): string {
  const u = uuid.trim().toLowerCase();
  if (/^[0-9a-f]{4}$/.test(u)) return `0000${u}-0000-1000-8000-00805f9b34fb`;
  if (/^[0-9a-f]{8}$/.test(u)) return `${u}-0000-1000-8000-00805f9b34fb`;
  return u;
}

export function uuidLabel(uuid: string): string {
  switch (uuid) {
    case PaxUUIDs.service: return 'PAX service';
    case PaxUUIDs.readChar: return 'PAX read';
    case PaxUUIDs.writeChar: return 'PAX write';
    case PaxUUIDs.notifyChar: return 'PAX notify';
    case PaxUUIDs.deviceInfoService: return 'Device Info';
    case PaxUUIDs.serialNumberChar: return 'Serial';
    case PaxUUIDs.modelNumberChar: return 'Model';
    case PaxUUIDs.firmwareRevChar: return 'Firmware';
    case PaxUUIDs.manufacturerChar: return 'Manufacturer';
    default: return uuid;
  }
}

// MARK: - Message types

export const MessageType = {
  actualTemp: 0x01, // Current oven temp; 16-bit LE, °C × 10
  heaterSetPoint: 0x02, // Target temp; 16-bit LE, °C × 10
  battery: 0x03, // State of charge; 1 byte, 0–100
  usage: 0x04,
  usageLimit: 0x05,
  lockStatus: 0x06, // 1 byte; 0 = unlocked, 1 = locked
  chargeStatus: 0x07,
  podInserted: 0x08, // Era only
  time: 0x09,
  displayName: 0x0a, // 1 byte length + UTF-8 bytes
  heaterRanges: 0x11,
  dynamicMode: 0x13, // 1 byte dynamic heating mode (PAX 3)
  colorTheme: 0x14,
  brightness: 0x15,
  hapticMode: 0x17,
  supportedAttribs: 0x18, // 64-bit bitfield of supported message types
  heatingParams: 0x19,
  uiMode: 0x1b,
  shellColor: 0x1c,
  lowSoCMode: 0x1e,
  currentTargetTemp: 0x1f, // Current PID target; 16-bit LE, °C × 10 (PAX 3)
  heatingState: 0x20, // Current oven state byte (PAX 3)
  haptics: 0x28,
  statusUpdate: 0xfe, // Request status; 64-bit LE bitfield of desired attrs
} as const;

export type MessageTypeName = keyof typeof MessageType;
export type MessageTypeValue = (typeof MessageType)[MessageTypeName];

const typeNames = new Map<number, MessageTypeName>(
  (Object.entries(MessageType) as [MessageTypeName, number][]).map(([k, v]) => [v, k]),
);

export function messageTypeName(value: number): MessageTypeName | undefined {
  return typeNames.get(value);
}

// MARK: - Heating state

export const HeatingState = {
  off: 0x00,
  standby: 0x01,
  heating: 0x02,
  ready: 0x03,
  cooling: 0x05,
  boost: 0x08,
} as const;
export type HeatingStateValue = (typeof HeatingState)[keyof typeof HeatingState];

export const heatingStateLabel: Record<HeatingStateValue, string> = {
  0x00: 'Off',
  0x01: 'Standby',
  0x02: 'Heating',
  0x03: 'Ready',
  0x05: 'Cooling',
  0x08: 'Boost',
};

// MARK: - Dynamic mode (PAX 3 heating profile)

export const DynamicMode = {
  standard: 0x00,
  boost: 0x01,
  efficiency: 0x02,
  stealth: 0x03,
  flavor: 0x04,
} as const;
export type DynamicModeValue = (typeof DynamicMode)[keyof typeof DynamicMode];

export const dynamicModes: { value: DynamicModeValue; label: string; icon: string }[] = [
  { value: 0x00, label: 'Standard', icon: '◎' },
  { value: 0x01, label: 'Boost', icon: '🔥' },
  { value: 0x02, label: 'Efficiency', icon: '🍃' },
  { value: 0x03, label: 'Stealth', icon: '🌙' },
  { value: 0x04, label: 'Flavor', icon: '✨' },
];

// MARK: - Preset temperatures (°C). Each is within 1 °F of the PAX 3's 360/380/400/420 °F.

export const presetTemps = [182, 193, 204, 215] as const;
export const MIN_TEMP_C = 182;
export const MAX_TEMP_C = 215;

export const cToF = (c: number) => Math.round((c * 9) / 5 + 32);

// MARK: - Packet

export interface PaxPacket {
  type: number;
  payload: Uint8Array;
}

export function statusRequest(attributes: number[]): PaxPacket {
  let bits = 0n;
  for (const a of attributes) {
    if (a < 64) bits |= 1n << BigInt(a);
  }
  const payload = new Uint8Array(8);
  new DataView(payload.buffer).setBigUint64(0, bits, true);
  return { type: MessageType.statusUpdate, payload };
}

export function setTemperature(celsius: number): PaxPacket {
  const payload = new Uint8Array(2);
  new DataView(payload.buffer).setUint16(0, Math.round(celsius) * 10, true);
  return { type: MessageType.heaterSetPoint, payload };
}

export function setDynamicMode(mode: DynamicModeValue): PaxPacket {
  return { type: MessageType.dynamicMode, payload: Uint8Array.of(mode) };
}

/** Attributes requested by every status poll (same set as the iOS app). */
export const coreStatusAttributes: number[] = [
  MessageType.actualTemp,
  MessageType.heaterSetPoint,
  MessageType.battery,
  MessageType.heatingState,
  MessageType.lockStatus,
  MessageType.dynamicMode,
  MessageType.currentTargetTemp,
  MessageType.displayName,
];

// MARK: - Device settings (formats from evertonstz/pax-romana and spoole50/pax3-explorer)

/** Settings read once on connect and after each change (too big to poll every 3 s). */
export const settingsAttributes: number[] = [
  MessageType.colorTheme,
  MessageType.brightness,
  MessageType.hapticMode,
  MessageType.uiMode,
];

// Brightness (0x15): 1 byte. pax3-explorer writes 5–128 so the LEDs never go fully dark.
const BRIGHT_MIN = 5;
const BRIGHT_MAX = 128;

export function setBrightness(percent: number): PaxPacket {
  const p = Math.min(100, Math.max(0, percent));
  return { type: MessageType.brightness, payload: Uint8Array.of(Math.round(BRIGHT_MIN + (p * (BRIGHT_MAX - BRIGHT_MIN)) / 100), 0) };
}

export function parseBrightness(payload: Uint8Array): number | undefined {
  if (payload.length < 1) return undefined;
  return Math.round(Math.min(100, Math.max(0, ((payload[0] - BRIGHT_MIN) * 100) / (BRIGHT_MAX - BRIGHT_MIN))));
}

// Haptics (0x17): 1 byte amplitude 0–128 (pax-romana). Not yet confirmed on a PAX 3.
const HAPTIC_MAX = 128;

export function setHaptics(percent: number): PaxPacket {
  const p = Math.min(100, Math.max(0, percent));
  return { type: MessageType.hapticMode, payload: Uint8Array.of(Math.round((p * HAPTIC_MAX) / 100)) };
}

export function parseHaptics(payload: Uint8Array): number | undefined {
  if (payload.length < 1) return undefined;
  return Math.round(Math.min(100, (payload[0] * 100) / HAPTIC_MAX));
}

// UI mode (0x1B): 0 = stock LEDs ("Default"), 1 = custom color theme.
export function setUiMode(mode: number): PaxPacket {
  return { type: MessageType.uiMode, payload: Uint8Array.of(mode) };
}

/**
 * Color theme (0x14): [count = 4] then four 8-byte LED states in the order startup, heating,
 * regulating, standby. Each state is r1 g1 b1 r2 g2 b2 animation frequency.
 * Byte values are the official app's themes as published by pax3-explorer / pax-romana.
 */
export interface ColorTheme {
  id: 'default' | 'ocean' | 'sunset' | 'mars';
  label: string;
  /** Swatch color for the picker. */
  swatch: string;
  /** 32 theme bytes, or null for Default (switch UI mode back to stock LEDs). */
  bytes: Uint8Array | null;
}

export const colorThemes: ColorTheme[] = [
  { id: 'default', label: 'Default', swatch: '#ffffff', bytes: null },
  { id: 'ocean', label: 'Ocean', swatch: '#c6ecfb', bytes: fromHex('0000ff006c750011 1307282800ff0010 245c430000ff0209 0014140000ff0106') },
  { id: 'sunset', label: 'Sunset', swatch: '#f7d65a', bytes: fromHex('ff73289900680105 ff7328990068000f fd9528990088020b ff727d00409a0106') },
  { id: 'mars', label: 'Mars', swatch: '#f08a78', bytes: fromHex('fa00003c1400021b ff00000302010011 ff16030302010209 fa1e0a040f0c0107') },
];

export function setColorTheme(bytes: Uint8Array): PaxPacket {
  const payload = new Uint8Array(33);
  payload[0] = 4;
  payload.set(bytes.subarray(0, 32), 1);
  return { type: MessageType.colorTheme, payload };
}

/** The 32 theme bytes from a color theme payload, or undefined if it's malformed. */
export function parseColorTheme(payload: Uint8Array): Uint8Array | undefined {
  if (payload.length < 33 || payload[0] !== 4) return undefined;
  return payload.slice(1, 33);
}

/** Which preset is active: Default when UI mode is 0, a matching theme when it's 1. */
export function activeColorTheme(uiMode: number | undefined, theme: Uint8Array | undefined): ColorTheme['id'] | undefined {
  if (uiMode === 0) return 'default';
  if (uiMode === 1 && theme) {
    const hex = toHex(theme);
    return colorThemes.find((t) => t.bytes && toHex(t.bytes) === hex)?.id;
  }
  return undefined;
}

// Display name (0x0A): [length][UTF-8 bytes], same layout the device reports.
export const MAX_NAME_BYTES = 24;

export function setDisplayName(name: string): PaxPacket {
  // Trim whole characters (not bytes) so a multi-byte character is never cut in half.
  let chars = Array.from(name.trim());
  let bytes = new TextEncoder().encode(chars.join(''));
  while (bytes.length > MAX_NAME_BYTES) {
    chars = chars.slice(0, -1);
    bytes = new TextEncoder().encode(chars.join(''));
  }
  const payload = new Uint8Array(1 + bytes.length);
  payload[0] = bytes.length;
  payload.set(bytes, 1);
  return { type: MessageType.displayName, payload };
}

// MARK: - Parsers

/** °C from a 16-bit LE tenths payload; rejects values outside 0–300 °C. */
export function parseTemperature(payload: Uint8Array): number | undefined {
  if (payload.length < 2) return undefined;
  const c = (payload[0] | (payload[1] << 8)) / 10;
  return c >= 0 && c <= 300 ? c : undefined;
}

export function parseBattery(payload: Uint8Array): number | undefined {
  return payload.length >= 1 ? payload[0] : undefined;
}

export function parseHeatingState(payload: Uint8Array): HeatingStateValue | undefined {
  if (payload.length < 1) return undefined;
  return payload[0] in heatingStateLabel ? (payload[0] as HeatingStateValue) : undefined;
}

export function parseLock(payload: Uint8Array): boolean | undefined {
  return payload.length >= 1 ? payload[0] !== 0 : undefined;
}

export function parseDynamicMode(payload: Uint8Array): DynamicModeValue | undefined {
  if (payload.length < 1) return undefined;
  return payload[0] <= 4 ? (payload[0] as DynamicModeValue) : undefined;
}

export function parseDisplayName(payload: Uint8Array): string | undefined {
  if (payload.length <= 1) return undefined;
  const len = payload[0];
  if (payload.length < 1 + len) return undefined;
  return new TextDecoder().decode(payload.subarray(1, 1 + len));
}

// MARK: - Hex helpers

export function toHex(bytes: Uint8Array, sep = ' '): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(sep);
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-f]/gi, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

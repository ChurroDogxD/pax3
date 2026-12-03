import { describe, expect, it } from 'vitest';
import {
  activeColorTheme,
  colorThemes,
  cToF,
  DynamicMode,
  HeatingState,
  MessageType,
  parseBattery,
  parseDisplayName,
  parseDynamicMode,
  parseHeatingState,
  parseLock,
  parseTemperature,
  parseBrightness,
  parseColorTheme,
  parseHaptics,
  presetTemps,
  setBrightness,
  setColorTheme,
  setDisplayName,
  setDynamicMode,
  setHaptics,
  toHex,
  setTemperature,
  statusRequest,
  normalizeUuid,
  PaxUUIDs,
} from '../src/pax/protocol';

describe('command builders', () => {
  it('setTemperature payload is tenths, little-endian', () => {
    const p = setTemperature(182);
    expect(p.type).toBe(0x02);
    expect([...p.payload]).toEqual([0x1c, 0x07]); // 1820
  });

  it('setDynamicMode payload', () => {
    const p = setDynamicMode(DynamicMode.stealth);
    expect(p.type).toBe(0x13);
    expect([...p.payload]).toEqual([0x03]);
  });

  it('statusRequest bitfield', () => {
    const p = statusRequest([MessageType.actualTemp, MessageType.battery, MessageType.heatingState]);
    expect(p.type).toBe(0xfe);
    // bits 1, 3 and 32 (0x20)
    expect([...p.payload]).toEqual([0x0a, 0, 0, 0, 0x01, 0, 0, 0]);
  });

  it('presets match the PAX 3 (each within 1 °F of 360/380/400/420)', () => {
    expect([...presetTemps]).toEqual([182, 193, 204, 215]);
    presetTemps.forEach((c, i) => expect(Math.abs((c * 9) / 5 + 32 - [360, 380, 400, 420][i])).toBeLessThanOrEqual(1));
    expect(cToF(182)).toBe(360);
  });
});

describe('parsers', () => {
  it('temperature', () => {
    expect(parseTemperature(Uint8Array.of(0xd2, 0x07))).toBeCloseTo(200.2);
    expect(parseTemperature(Uint8Array.of(0x01))).toBeUndefined();
    expect(parseTemperature(Uint8Array.of(0xff, 0xff))).toBeUndefined(); // > 300 °C rejected
  });

  it('state bytes', () => {
    expect(parseHeatingState(Uint8Array.of(0x03))).toBe(HeatingState.ready);
    expect(parseHeatingState(Uint8Array.of(0x04))).toBeUndefined();
    expect(parseDynamicMode(Uint8Array.of(0x04))).toBe(DynamicMode.flavor);
    expect(parseLock(Uint8Array.of(0x01))).toBe(true);
    expect(parseBattery(Uint8Array.of(100))).toBe(100);
  });

  it('display name', () => {
    expect(parseDisplayName(Uint8Array.of(2, 0x48, 0x69, 0, 0))).toBe('Hi');
    expect(parseDisplayName(Uint8Array.of(9, 0x48))).toBeUndefined(); // truncated
    expect(parseDisplayName(Uint8Array.of(1))).toBeUndefined();
  });
});

describe('device settings', () => {
  it('brightness maps 0–100 % onto 5–128 and back', () => {
    expect([...setBrightness(100).payload]).toEqual([128, 0]);
    expect([...setBrightness(0).payload]).toEqual([5, 0]);
    expect(setBrightness(50).type).toBe(0x15);
    expect(parseBrightness(Uint8Array.of(128))).toBe(100);
    expect(parseBrightness(Uint8Array.of(5))).toBe(0);
    expect(parseBrightness(Uint8Array.of(0))).toBe(0); // below the floor clamps
  });

  it('haptics maps 0–100 % onto 0–128 on attribute 0x17', () => {
    expect(setHaptics(100).type).toBe(0x17);
    expect([...setHaptics(100).payload]).toEqual([128]);
    expect([...setHaptics(50).payload]).toEqual([64]);
    expect(parseHaptics(Uint8Array.of(64))).toBe(50);
  });

  it('color theme packet matches the pax-romana Sunset vector', () => {
    const sunset = colorThemes.find((t) => t.id === 'sunset')!.bytes!;
    const p = setColorTheme(sunset);
    const plain = Uint8Array.of(p.type, ...p.payload);
    // decrypted packet from pax-romana's ColorThemeMessage test (first 34 bytes)
    expect(toHex(plain, '').toLowerCase()).toBe(
      '1404ff73289900680105ff7328990068000ffd9528990088020bff727d00409a0106',
    );
    expect(parseColorTheme(p.payload)).toEqual(sunset);
  });

  it('works out the active color mode', () => {
    const mars = colorThemes.find((t) => t.id === 'mars')!.bytes!;
    expect(activeColorTheme(0, mars)).toBe('default');
    expect(activeColorTheme(1, mars)).toBe('mars');
    expect(activeColorTheme(1, new Uint8Array(32))).toBeUndefined(); // custom theme
    expect(activeColorTheme(undefined, undefined)).toBeUndefined();
  });

  it('display name is length-prefixed UTF-8, capped without splitting characters', () => {
    expect([...setDisplayName(' Hi ').payload]).toEqual([2, 0x48, 0x69]);
    const long = setDisplayName('é'.repeat(20)); // 2 bytes each
    expect(long.payload[0]).toBe(24);
    expect(parseDisplayName(long.payload)).toBe('é'.repeat(12));
  });
});

describe('normalizeUuid', () => {
  it('lowercases full UUIDs', () => {
    expect(normalizeUuid('8E320203-64D2-11E6-BDF4-0800200C9A66')).toBe(PaxUUIDs.notifyChar);
  });
  it('expands 16- and 32-bit short forms', () => {
    expect(normalizeUuid('2A25')).toBe(PaxUUIDs.serialNumberChar);
    expect(normalizeUuid('0000180A')).toBe(PaxUUIDs.deviceInfoService);
  });
  it('leaves canonical UUIDs unchanged', () => {
    expect(normalizeUuid(PaxUUIDs.readChar)).toBe(PaxUUIDs.readChar);
  });
});

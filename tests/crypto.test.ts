// Wire-protocol vectors computed independently with OpenSSL (copied from
// PaxProtocolTests.swift in LeeRodney/pax3-controller), so a crypto bug can't hide by being
// used to both encrypt and decrypt:
//   key = AES-128-ECB(K=F7C866C38F78753086293BD57DD32540, "ABCD1234ABCD1234")
//   ct  = AES-128-OFB(K=key, IV=000102…0F, plaintext)
import { describe, expect, it } from 'vitest';
import { decodePacket, deriveKey, encodePacket, encryptBytes, PaxError } from '../src/pax/crypto';
import {
  concatBytes,
  fromHex,
  MessageType,
  parseBattery,
  parseDisplayName,
  parseTemperature,
  setTemperature,
} from '../src/pax/protocol';

const serial = 'ABCD1234';
const expectedKeyHex = 'e4a604f5ac59a51fd6efc67712d3a689';
const iv = fromHex('000102030405060708090a0b0c0d0e0f');
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('key derivation', () => {
  it('matches OpenSSL', async () => {
    expect(hex((await deriveKey(serial)).raw)).toBe(expectedKeyHex);
  });
  it('is case-insensitive and trims whitespace', async () => {
    expect(hex((await deriveKey(' abcd1234 ')).raw)).toBe(expectedKeyHex);
  });
  it('differs for a different serial', async () => {
    expect(hex((await deriveKey('ABCD1235')).raw)).not.toBe(expectedKeyHex);
  });
});

describe('encryption vectors', () => {
  it('battery packet ciphertext matches OpenSSL', async () => {
    const key = await deriveKey(serial);
    const wire = await encryptBytes(fromHex('034c0000000000000000000000000000'), key, iv);
    expect(wire.length).toBe(32);
    expect(hex(wire.subarray(0, 16))).toBe('8f8a323411af0f60cd750c9799117375');
    expect(hex(wire.subarray(16))).toBe(hex(iv));
  });

  it('decrypts the OpenSSL battery packet', async () => {
    const key = await deriveKey(serial);
    const { packet } = await decodePacket(concatBytes(fromHex('8f8a323411af0f60cd750c9799117375'), iv), key);
    expect(packet.type).toBe(MessageType.battery);
    expect(parseBattery(packet.payload)).toBe(76);
  });

  it('decrypts the OpenSSL set-point packet', async () => {
    const key = await deriveKey(serial);
    const { packet } = await decodePacket(concatBytes(fromHex('8eda353411af0f60cd750c9799117375'), iv), key);
    expect(packet.type).toBe(MessageType.heaterSetPoint);
    expect(parseTemperature(packet.payload)).toBe(182);
  });

  it('decrypts a 57-byte DisplayName packet (longer than 32, not a multiple of 32)', async () => {
    const key = await deriveKey(serial);
    const ct = fromHex('86e17e5d67c66107ed2763f8f4312334d6f556a85344e3f5f3912591e96f845ceb2e461759e28f3688');
    const { packet } = await decodePacket(concatBytes(ct, iv), key);
    expect(packet.type).toBe(MessageType.displayName);
    expect(packet.payload[0]).toBe(39);
    expect(parseDisplayName(packet.payload)).toBe('Living Room PAX 3 With A Very Long Name');
  });

  it('wrong key does not decode to the battery value', async () => {
    const other = await deriveKey('ZZZZ9999');
    const wire = concatBytes(fromHex('8f8a323411af0f60cd750c9799117375'), iv);
    const decoded = await decodePacket(wire, other).catch(() => undefined);
    expect(decoded?.packet.type === MessageType.battery && decoded.packet.payload[0] === 76).toBe(false);
  });
});

describe('packet framing', () => {
  it('round-trips with a fresh random IV each time', async () => {
    const key = await deriveKey(serial);
    const a = await encodePacket(setTemperature(204), key);
    const b = await encodePacket(setTemperature(204), key);
    expect(a.length).toBe(32);
    expect(hex(a)).not.toBe(hex(b));
    const { packet, plaintext } = await decodePacket(a, key);
    expect(packet.type).toBe(MessageType.heaterSetPoint);
    expect(parseTemperature(packet.payload)).toBe(204);
    expect(plaintext.length).toBe(16);
  });

  it('encodes long packets padded to a multiple of 16 and decodes them back', async () => {
    const key = await deriveKey(serial);
    const payload = Uint8Array.from({ length: 33 }, (_, i) => i + 1);
    const wire = await encodePacket({ type: MessageType.colorTheme, payload }, key);
    expect(wire.length).toBe(48 + 16);
    const { packet } = await decodePacket(wire, key);
    expect(packet.type).toBe(MessageType.colorTheme);
    expect([...packet.payload.subarray(0, 33)]).toEqual([...payload]);
    expect([...packet.payload.subarray(33)]).toEqual(new Array(14).fill(0));
  });

  it('rejects packets of 16 bytes or less', async () => {
    const key = await deriveKey(serial);
    for (const n of [0, 1, 16]) {
      await expect(decodePacket(new Uint8Array(n), key)).rejects.toThrow(/too short/);
    }
  });

  it('throws unknownMessageType for an unknown type byte', async () => {
    const key = await deriveKey(serial);
    const wire = await encryptBytes(fromHex('ee000000000000000000000000000000'), key, iv);
    const err = await decodePacket(wire, key).catch((e) => e);
    expect(err).toBeInstanceOf(PaxError);
    expect(err.kind).toBe('unknownMessageType');
    expect(err.typeByte).toBe(0xee);
  });
});

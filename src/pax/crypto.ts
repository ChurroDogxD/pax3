// PAX packet crypto — ported from PaxCrypto in PaxProtocol.swift.
//
// Key   = AES-128-ECB(sharedKey, UTF-8(upper(serial) + upper(serial)) padded/truncated to 16 B)
// Wire  = [ciphertext N bytes][IV 16 bytes], AES-128-OFB
//
// WebCrypto has no ECB or OFB mode, so both are built from AES-CBC:
//  • ECB of one block  = CBC(iv = 0) of that block; keep the first 16 output bytes
//    (WebCrypto always appends a PKCS#7 padding block, which we drop).
//  • OFB keystream     = CBC(iv = IV) of N zero bytes: C1 = E(IV), C2 = E(C1), …
//    which is exactly O1, O2, … of OFB. XOR it with the data.

import { concatBytes, messageTypeName, type PaxPacket } from './protocol';

export class PaxError extends Error {
  constructor(
    readonly kind:
      | 'keyDerivationFailed'
      | 'decryptionFailed'
      | 'unknownMessageType'
      | 'notConnected'
      | 'missingCharacteristic',
    message: string,
    readonly typeByte?: number,
  ) {
    super(message);
    this.name = 'PaxError';
  }
}

// Shared key from public reverse-engineering research. Not a secret: it is hardcoded in
// every PAX mobile app and documented in multiple public write-ups.
const SHARED_KEY = Uint8Array.from([
  0xf7, 0xc8, 0x66, 0xc3, 0x8f, 0x78, 0x75, 0x30, 0x86, 0x29, 0x3b, 0xd5, 0x7d, 0xd3, 0x25, 0x40,
]);

const subtle = () => globalThis.crypto.subtle;

/** Copies into a fresh ArrayBuffer (keeps WebCrypto's BufferSource typing happy). */
const ab = (u8: Uint8Array): ArrayBuffer => u8.slice().buffer as ArrayBuffer;

export interface SessionKey {
  raw: Uint8Array;
  cbc: CryptoKey;
}

async function importCbc(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey('raw', ab(raw), { name: 'AES-CBC' }, false, ['encrypt']);
}

async function ecbEncryptBlock(key: CryptoKey, block: Uint8Array): Promise<Uint8Array> {
  const out = await subtle().encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, key, ab(block));
  return new Uint8Array(out, 0, 16).slice();
}

export async function importSessionKey(raw: Uint8Array): Promise<SessionKey> {
  return { raw: raw.slice(), cbc: await importCbc(raw) };
}

export function normalizeSerial(serial: string): string {
  return serial.trim().toUpperCase();
}

export async function deriveKey(serialNumber: string): Promise<SessionKey> {
  const serial = normalizeSerial(serialNumber);
  if (!serial) throw new PaxError('keyDerivationFailed', 'Serial number is empty');
  const doubled = new TextEncoder().encode(serial + serial);
  const block = new Uint8Array(16);
  block.set(doubled.subarray(0, 16));
  const shared = await importCbc(SHARED_KEY);
  const raw = await ecbEncryptBlock(shared, block);
  return importSessionKey(raw);
}

/** OFB is symmetric: the same call encrypts and decrypts. */
async function ofb(key: SessionKey, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  if (data.length === 0) return new Uint8Array();
  const blocks = Math.ceil(data.length / 16);
  const zeros = new Uint8Array(blocks * 16);
  const ks = new Uint8Array(
    await subtle().encrypt({ name: 'AES-CBC', iv: ab(iv) }, key.cbc, ab(zeros)),
  );
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ ks[i];
  return out;
}

/** Encrypts plaintext with the given IV (random if omitted) and returns [ciphertext][IV]. */
export async function encryptBytes(
  plaintext: Uint8Array,
  key: SessionKey,
  iv?: Uint8Array,
): Promise<Uint8Array> {
  const theIv = iv ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  if (theIv.length !== 16) throw new Error('IV must be 16 bytes');
  return concatBytes(await ofb(key, theIv, plaintext), theIv);
}

export async function decryptBytes(packet: Uint8Array, key: SessionKey): Promise<Uint8Array> {
  if (packet.length <= 16) {
    throw new PaxError('decryptionFailed', `Packet too short (${packet.length} B)`);
  }
  const ciphertext = packet.subarray(0, packet.length - 16);
  const iv = packet.subarray(packet.length - 16);
  return ofb(key, iv, ciphertext);
}

/**
 * Builds the plaintext [type][payload][zero pad] and encrypts it with a random IV.
 * Plaintext is 16 bytes for normal commands; longer ones (color theme, long names) are padded
 * to the next multiple of 16, as pax3-explorer does.
 */
export async function encodePacket(packet: PaxPacket, key: SessionKey, iv?: Uint8Array) {
  const plain = new Uint8Array(Math.max(16, Math.ceil((1 + packet.payload.length) / 16) * 16));
  plain[0] = packet.type;
  plain.set(packet.payload, 1);
  return encryptBytes(plain, key, iv);
}

export async function decodePacket(
  data: Uint8Array,
  key: SessionKey,
): Promise<{ packet: PaxPacket; plaintext: Uint8Array }> {
  const plaintext = await decryptBytes(data, key);
  const type = plaintext[0];
  if (messageTypeName(type) === undefined) {
    throw new PaxError(
      'unknownMessageType',
      `Unknown message type: 0x${type.toString(16)}`,
      type,
    );
  }
  return { packet: { type, payload: plaintext.slice(1) }, plaintext };
}

// Controller behaviour against the simulated PAX 3 (mirrors PaxDeviceViewModelTests.swift).
import { describe, expect, it, vi } from 'vitest';
import { memorySerialStore, PaxController, type SerialStore } from '../src/pax/controller';
import { deriveKey, encryptBytes } from '../src/pax/crypto';
import { MockTransport, type MockScenario } from '../src/pax/mock';
import type { TransportEvent } from '../src/pax/transport';
import {
  activeColorTheme,
  colorThemes,
  concatBytes,
  DynamicMode,
  MessageType,
  parseTemperature,
  PaxUUIDs,
} from '../src/pax/protocol';

const waitFor = (fn: () => void, timeout = 2000) => vi.waitFor(fn, { timeout, interval: 5 });

function setup(scenario: MockScenario = 'normal', store: SerialStore = memorySerialStore()) {
  const mock = new MockTransport(scenario, 5);
  const ctrl = new PaxController(mock, { handshakeTimeoutMs: 300, pollIntervalMs: 40, serialStore: store });
  return { mock, ctrl, store };
}

async function connected(scenario: MockScenario = 'normal') {
  const s = setup(scenario);
  await s.ctrl.connect();
  await waitFor(() => expect(s.ctrl.state.connection.kind).toBe('ready'));
  await waitFor(() => expect(s.ctrl.state.batteryLevel).toBe(76));
  return s;
}

describe('PaxController', () => {
  it('connects and loads telemetry', async () => {
    const { ctrl } = await connected();
    await waitFor(() => expect(ctrl.state.displayName).toBe('My PAX'));
    const s = ctrl.state;
    expect(s.actualTempC).toBe(25);
    expect(s.targetTempC).toBe(193);
    expect(s.currentTargetTempC).toBe(193);
    expect(s.modelNumber).toBe('PAX 3');
    expect(s.firmwareRevision).toBe('1.0.0-mock');
    expect(s.serialNumber).toBe('ABCD1234');
    expect(s.paxServiceConfirmed).toBe(true);
    expect(s.serialSuspect).toBe(false);
  });

  it('sends a preset and reflects the device confirmation', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setTemperature(204);
    await waitFor(() => expect(ctrl.state.targetTempC).toBe(204));
    const sent = mock.receivedCommands.filter((p) => p.type === MessageType.heaterSetPoint);
    expect(parseTemperature(sent.at(-1)!.payload)).toBe(204);
  });

  it('rounds and clamps custom temperatures', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setTemperature(199.6);
    await waitFor(() => expect(ctrl.state.targetTempC).toBe(200));
    ctrl.setTemperature(250);
    await waitFor(() => expect(ctrl.state.targetTempC).toBe(215));
    expect(mock.setPointC).toBe(215);
  });

  it('status polls do not undo the slider pick', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setCustomTarget(210);
    const before = mock.receivedCommands.length;
    await waitFor(() => expect(mock.receivedCommands.length).toBeGreaterThan(before + 2));
    expect(ctrl.state.customTargetTempC).toBe(210);
  });

  it('heats up over successive polls', async () => {
    const { ctrl } = await connected();
    ctrl.setTemperature(193);
    await waitFor(() => {
      expect(ctrl.state.actualTempC).toBe(193);
      expect(ctrl.state.heatingState).toBe(0x03); // ready
    });
  });

  it('sends dynamic mode', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setDynamicMode(DynamicMode.flavor);
    await waitFor(() => expect(mock.dynamicMode).toBe(DynamicMode.flavor));
    expect(ctrl.state.dynamicMode).toBe(DynamicMode.flavor);
  });

  it('sends commands queued before ready once ready', async () => {
    const { ctrl, mock } = setup();
    ctrl.setTemperature(182);
    await ctrl.connect();
    await waitFor(() => expect(mock.setPointC).toBe(182));
  });

  it('decodes a long display name packet', async () => {
    const { ctrl } = await connected('longName');
    await waitFor(() => expect(ctrl.state.displayName).toBe('Living Room PAX 3 With A Very Long Name'));
  });

  it('splits a read made of concatenated 32-byte packets', async () => {
    const { ctrl, mock } = await connected();
    const key = await deriveKey(MockTransport.serial);
    const a = await encryptBytes(Uint8Array.of(MessageType.battery, 42, ...new Uint8Array(14)), key);
    const b = await encryptBytes(Uint8Array.of(MessageType.lockStatus, 1, ...new Uint8Array(14)), key);
    mock.battery = 42;
    mock.isLocked = true;
    mock.onEvent({ type: 'read', uuid: PaxUUIDs.readChar, data: concatBytes(a, b) });
    await waitFor(() => {
      expect(ctrl.state.batteryLevel).toBe(42);
      expect(ctrl.state.isLocked).toBe(true);
    });
  });

  it('times out when the device is unreachable', async () => {
    const { ctrl } = setup('unreachable');
    await ctrl.connect();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('error'));
    expect(ctrl.state.connection).toMatchObject({ message: expect.stringContaining("Couldn't reach the PAX") });
  });

  it('asks for the serial when it cannot be read, then remembers it', async () => {
    const store = memorySerialStore();
    const { ctrl } = setup('serialError', store);
    await ctrl.connect();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('needSerial'));
    // Handshake timeout must not fire while waiting for the user.
    await new Promise((r) => setTimeout(r, 400));
    expect(ctrl.state.connection.kind).toBe('needSerial');

    expect(await ctrl.submitSerial('nope!')).toBe(false);
    expect(await ctrl.submitSerial('abcd1234')).toBe(true);
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('ready'));
    await waitFor(() => expect(ctrl.state.batteryLevel).toBe(76));
    expect(ctrl.state.serialFromUser).toBe(true);
    expect(store.get(MockTransport.deviceId)).toBe('ABCD1234');

    // Next connection uses the saved serial without asking.
    ctrl.disconnect();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('idle'));
    await ctrl.reconnect();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('ready'));
    await waitFor(() => expect(ctrl.state.batteryLevel).toBe(76));
  });

  it('flags a wrong serial when packets fail to decode', async () => {
    const { ctrl } = setup('serialError');
    await ctrl.connect();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('needSerial'));
    await ctrl.submitSerial('ZZZZ9999');
    await waitFor(() => expect(ctrl.state.serialSuspect).toBe(true));
    ctrl.forgetSerial();
    expect(ctrl.state.connection.kind).toBe('needSerial');
    await ctrl.submitSerial('ABCD1234');
    await waitFor(() => expect(ctrl.state.batteryLevel).toBe(76));
  });

  it('shows an error on unexpected disconnect', async () => {
    const { ctrl } = await connected('dropAfterReady');
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('error'), 3000);
    expect(ctrl.state.batteryLevel).toBeUndefined();
    expect(ctrl.state.canReconnect).toBe(true);
  });

  it('returns to idle on a clean disconnect', async () => {
    const { ctrl } = await connected();
    ctrl.disconnect();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('idle'));
    expect(ctrl.state.batteryLevel).toBeUndefined();
  });

  it('switching devices drops the current one and reconnects', async () => {
    const { ctrl } = await connected();
    await ctrl.switchDevice();
    expect(ctrl.state.batteryLevel).toBeUndefined();
    await waitFor(() => expect(ctrl.state.connection.kind).toBe('ready'));
    await waitFor(() => expect(ctrl.state.batteryLevel).toBe(76));
  });

  it('reads LED and haptics settings on connect', async () => {
    const { ctrl } = await connected();
    await waitFor(() => {
      expect(ctrl.state.brightness).toBe(100);
      expect(ctrl.state.haptics).toBe(100);
      expect(ctrl.state.uiMode).toBe(0);
    });
  });

  it('sets brightness and haptics and reads them back', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setBrightness(0);
    ctrl.setHaptics(50);
    await waitFor(() => {
      expect(mock.brightnessRaw).toBe(5);
      expect(mock.hapticRaw).toBe(64);
    });
    await waitFor(() => {
      expect(ctrl.state.brightness).toBe(0);
      expect(ctrl.state.haptics).toBe(50);
    });
  });

  it('switches color themes, including back to Default', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setColorTheme('ocean');
    const ocean = colorThemes.find((t) => t.id === 'ocean')!.bytes!;
    await waitFor(() => expect(mock.colorTheme).toEqual(ocean));
    await waitFor(() => expect(activeColorTheme(ctrl.state.uiMode, ctrl.state.colorTheme)).toBe('ocean'));
    ctrl.setColorTheme('default');
    await waitFor(() => expect(mock.uiMode).toBe(0));
    await waitFor(() => expect(activeColorTheme(ctrl.state.uiMode, ctrl.state.colorTheme)).toBe('default'));
  });

  it('renames the device', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setDisplayName('Desk PAX');
    await waitFor(() => expect(mock.displayName).toBe('Desk PAX'));
    // A status poll already in flight can briefly report the old name before the read-back lands.
    await waitFor(() => expect(ctrl.state.displayName).toBe('Desk PAX'));
  });

  it('pauses polling while hidden', async () => {
    const { ctrl, mock } = await connected();
    ctrl.setVisible(false);
    await new Promise((r) => setTimeout(r, 30));
    const n = mock.receivedCommands.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(mock.receivedCommands.length).toBe(n);
    ctrl.setVisible(true);
    await waitFor(() => expect(mock.receivedCommands.length).toBeGreaterThan(n));
  });

  describe('handshake edge cases', () => {
    /** Rewrites (or drops, by returning undefined) transport events before the controller sees them. */
    function intercept(mock: MockTransport, fn: (e: TransportEvent) => TransportEvent | undefined) {
      const orig = mock.onEvent;
      mock.onEvent = (e) => {
        const out = fn(e);
        if (out) orig(out);
      };
    }

    it('still times out after the user enters a serial if notifications never start', async () => {
      const { ctrl, mock } = setup('serialError');
      intercept(mock, (e) => (e.type === 'notifyState' ? undefined : e));
      await ctrl.connect();
      await waitFor(() => expect(ctrl.state.connection.kind).toBe('needSerial'));
      await ctrl.submitSerial('ABCD1234');
      expect(ctrl.state.connection.kind).toBe('discovering');
      await waitFor(() => expect(ctrl.state.connection.kind).toBe('error'));
      expect(ctrl.state.connection).toMatchObject({ message: expect.stringContaining("Couldn't reach the PAX") });
    });

    it('fails when notifications fail to start while waiting for the serial', async () => {
      const { ctrl, mock } = setup('serialError');
      intercept(mock, (e) =>
        e.type === 'notifyState' ? { type: 'error', message: 'subscribe failed', uuid: PaxUUIDs.notifyChar } : e,
      );
      await ctrl.connect();
      await waitFor(() => expect(ctrl.state.connection).toMatchObject({ kind: 'error', message: 'subscribe failed' }));
    });

    it('asks for the serial when the device reports an empty one', async () => {
      const store = memorySerialStore();
      const { ctrl, mock } = setup('normal', store);
      intercept(mock, (e) =>
        e.type === 'read' && e.uuid === PaxUUIDs.serialNumberChar ? { ...e, data: new Uint8Array(4) } : e,
      );
      await ctrl.connect();
      await waitFor(() => expect(ctrl.state.connection.kind).toBe('needSerial'));
      expect(store.get(MockTransport.deviceId)).toBeUndefined();
    });

    it('becomes ready when the browser reports uppercase UUIDs (Bluefy/iOS)', async () => {
      const { ctrl, mock } = setup();
      intercept(mock, (e) => ('uuid' in e && e.uuid ? { ...e, uuid: e.uuid.toUpperCase() } : e));
      await ctrl.connect();
      await waitFor(() => expect(ctrl.state.connection.kind).toBe('ready'));
      await waitFor(() => expect(ctrl.state.batteryLevel).toBe(76));
      expect(ctrl.state.paxServiceConfirmed).toBe(true);
    });

    it('fails fast on an uppercase notify subscription error', async () => {
      const { ctrl, mock } = setup('serialError');
      intercept(mock, (e) =>
        e.type === 'notifyState'
          ? { type: 'error', message: 'subscribe failed', uuid: PaxUUIDs.notifyChar.toUpperCase() }
          : e,
      );
      await ctrl.connect();
      await waitFor(() => expect(ctrl.state.connection).toMatchObject({ kind: 'error', message: 'subscribe failed' }));
    });

    it('drops commands queued before a connection attempt that failed', async () => {
      const { ctrl, mock } = setup();
      ctrl.setTemperature(182);
      mock.onEvent({ type: 'connectFailed', error: 'boom' });
      expect(ctrl.state.connection.kind).toBe('error');
      await ctrl.connect();
      await waitFor(() => expect(ctrl.state.batteryLevel).toBe(76));
      await new Promise((r) => setTimeout(r, 50));
      expect(mock.receivedCommands.some((p) => p.type === MessageType.heaterSetPoint)).toBe(false);
    });
  });
});

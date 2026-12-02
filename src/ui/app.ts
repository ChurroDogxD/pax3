// DOM bindings: builds the dynamic bits once and updates elements from controller state.

import { connectionLabel, isValidSerial, type PaxController } from '../pax/controller';
import {
  activeColorTheme,
  colorThemes,
  dynamicModes,
  MAX_TEMP_C,
  MIN_TEMP_C,
  type DynamicModeValue,
  type HeatingStateValue,
} from '../pax/protocol';

type Unit = 'C' | 'F';

const $ = <T extends Element = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as unknown as T;
};

const UNIT_KEY = 'pax3web.unit';

function loadUnit(): Unit {
  try { return localStorage.getItem(UNIT_KEY) === 'C' ? 'C' : 'F'; } catch { return 'F'; }
}

const toUnit = (c: number, unit: Unit) => (unit === 'F' ? (c * 9) / 5 + 32 : c);

function fmtTemp(c: number | undefined, unit: Unit, withUnit = true): string {
  if (c === undefined) return '--';
  return `${Math.round(toUnit(c, unit))}${withUnit ? `°${unit}` : ''}`;
}

// ---------- Oven status wording ----------

const ovenLabel: Record<HeatingStateValue, string> = {
  0x00: 'Oven off',
  0x01: 'Standby',
  0x02: 'Heating',
  0x03: 'Ready',
  0x05: 'Cooling',
  0x08: 'Boosting',
};
const stateClass: Record<HeatingStateValue, string> = {
  0x00: 'off', 0x01: 'off', 0x02: 'heating', 0x03: 'ready', 0x05: 'cooling', 0x08: 'boost',
};

// ---------- Heating modes ----------

const modeDescriptions: Record<DynamicModeValue, string> = {
  0x00: 'holds the oven steady at the temperature you set.',
  0x01: 'heats up faster and runs hotter while you draw.',
  0x02: 'raises the temperature gradually over a session to get more out of each load.',
  0x03: 'drops the heat between draws to cut down on lingering vapor.',
  0x04: 'keeps the oven cooler between draws to preserve taste.',
};

// Simple 26×26 circle icons, drawn in currentColor so they invert on the selected pill.
const ring = '<circle cx="13" cy="13" r="11.5" fill="none" stroke="currentColor" stroke-width="1.5"/>';
const modeIcons: Record<DynamicModeValue, string> = {
  0x00: `${ring}<path d="M2.5 14.5c3-2.5 6-2.5 10.5 0s7.5 2.5 10.5 0A10.5 10.5 0 0 1 2.5 14.5Z" fill="currentColor"/>`,
  0x01: `${ring}<circle cx="13" cy="13" r="4" fill="currentColor"/>${[0, 45, 90, 135, 180, 225, 270, 315]
    .map((a) => `<path d="M13 4.5v2.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" transform="rotate(${a} 13 13)"/>`)
    .join('')}`,
  0x02: `${ring}<path d="M8 18c0-6 4-10 10-10 0 6-4 10-10 10Zm0 0 5-5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  0x03: `${ring}<path d="M15.5 6.5a7 7 0 1 0 4 11.5 6 6 0 0 1-4-11.5Z" fill="currentColor"/>`,
  0x04: `${ring}<path d="M13 6c2.5 3.4 4.5 5.8 4.5 8.3a4.5 4.5 0 0 1-9 0C8.5 11.8 10.5 9.4 13 6Z" fill="currentColor"/>`,
};

const lockIcons = {
  locked: '<svg viewBox="0 0 24 24" width="26" height="26"><rect x="5" y="10.5" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  unlocked: '<svg viewBox="0 0 24 24" width="26" height="26"><rect x="5" y="10.5" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 10.5V7.5a4 4 0 0 1 7.7-1.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
};

// ---------- Dial geometry (270° arc, gap at the bottom) ----------

const CX = 150, CY = 150, R = 120;
const START = 135; // degrees, measured clockwise from 3 o'clock (bottom-left)
const SWEEP = 270;

function point(deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [CX + R * Math.cos(rad), CY + R * Math.sin(rad)];
}

function arc(fromFrac: number, toFrac: number): string {
  const a1 = START + SWEEP * fromFrac;
  const a2 = START + SWEEP * Math.max(toFrac, fromFrac + 0.0001);
  const [x1, y1] = point(a1);
  const [x2, y2] = point(a2);
  const large = a2 - a1 > 180 ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

const frac = (c: number) => (Math.min(MAX_TEMP_C, Math.max(MIN_TEMP_C, c)) - MIN_TEMP_C) / (MAX_TEMP_C - MIN_TEMP_C);

export function mountApp(ctrl: PaxController): void {
  let unit = loadUnit();
  let dragging = false;
  let sendTimer: ReturnType<typeof setTimeout> | undefined;

  // --- static elements ---
  const connectPanel = $('connect-panel');
  const devicePanel = $('device-panel');
  const deviceArt = $('device-art');
  const connectTitle = $('connect-title');
  const connectDetail = $('connect-detail');
  const btnConnect = $<HTMLButtonElement>('btn-connect');
  const btnReconnect = $<HTMLButtonElement>('btn-reconnect');
  const btnCancel = $<HTMLButtonElement>('btn-cancel');
  const serialForm = $<HTMLFormElement>('serial-form');
  const serialInput = $<HTMLInputElement>('serial-input');
  const serialError = $('serial-error');
  const settings = $('settings');
  const dial = $<SVGSVGElement>('dial');
  const dialFill = $<SVGPathElement>('dial-fill');
  const dialKnob = $<SVGCircleElement>('dial-knob');
  const dialCenter = $('dial-center');

  $<SVGPathElement>('dial-track').setAttribute('d', arc(0, 1));

  // --- mode pills ---
  const modeBox = $('modes');
  const modeBtns = dynamicModes.map((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mode-pill';
    b.setAttribute('aria-label', `${m.label} mode`);
    b.innerHTML = `<svg viewBox="0 0 26 26" aria-hidden="true">${modeIcons[m.value]}</svg><span>${m.label}</span>`;
    b.addEventListener('click', () => ctrl.setDynamicMode(m.value));
    modeBox.append(b);
    return { m, b };
  });

  // --- connection buttons ---
  btnConnect.addEventListener('click', () => void ctrl.connect());
  btnReconnect.addEventListener('click', () => void ctrl.reconnect());
  btnCancel.addEventListener('click', () => ctrl.cancel());
  $('btn-fix-serial').addEventListener('click', () => ctrl.forgetSerial());

  serialForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const v = serialInput.value;
    if (!isValidSerial(v)) {
      serialError.textContent = 'Use the letters and digits of the serial only (usually 8).';
      serialError.hidden = false;
      return;
    }
    serialError.hidden = true;
    serialInput.blur();
    await ctrl.submitSerial(v);
  });

  // --- temperature: dial, +/- and keyboard ---
  /** Shows a new pick right away and sends it to the device after a short pause. */
  function pick(c: number, sendAfterMs: number) {
    const clamped = Math.round(Math.min(MAX_TEMP_C, Math.max(MIN_TEMP_C, c)));
    ctrl.setCustomTarget(clamped);
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => ctrl.setTemperature(clamped), sendAfterMs);
  }

  function tempFromPointer(ev: PointerEvent): number {
    const rect = dial.getBoundingClientRect();
    const x = ((ev.clientX - rect.left) / rect.width) * 300;
    const y = ((ev.clientY - rect.top) / rect.height) * 300;
    const angle = ((Math.atan2(y - CY, x - CX) * 180) / Math.PI + 360) % 360;
    let rel = (angle - START + 360) % 360;
    if (rel > SWEEP) rel = rel > SWEEP + (360 - SWEEP) / 2 ? 0 : SWEEP; // in the bottom gap: snap to nearest end
    return MIN_TEMP_C + (rel / SWEEP) * (MAX_TEMP_C - MIN_TEMP_C);
  }

  dial.addEventListener('pointerdown', (ev) => {
    const rect = dial.getBoundingClientRect();
    const dx = ev.clientX - (rect.left + rect.width / 2);
    const dy = ev.clientY - (rect.top + rect.height / 2);
    // Only the ring is draggable, not the middle of the dial.
    if (Math.hypot(dx, dy) < rect.width * 0.3) return;
    dragging = true;
    dial.classList.add('dragging');
    dial.setPointerCapture(ev.pointerId);
    if (sendTimer) clearTimeout(sendTimer);
    ctrl.setCustomTarget(Math.round(tempFromPointer(ev)));
  });
  dial.addEventListener('pointermove', (ev) => {
    if (dragging) ctrl.setCustomTarget(Math.round(tempFromPointer(ev)));
  });
  const endDrag = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    dial.classList.remove('dragging');
    pick(tempFromPointer(ev), 0);
  };
  dial.addEventListener('pointerup', endDrag);
  dial.addEventListener('pointercancel', endDrag);
  dial.addEventListener('keydown', (ev) => {
    const step = ev.key === 'ArrowUp' || ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowDown' || ev.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    ev.preventDefault();
    pick(ctrl.state.customTargetTempC + step, 600);
  });

  // The device takes whole °C, so +/- move 1 °C (about 2 °F).
  $('btn-minus').addEventListener('click', () => pick(ctrl.state.customTargetTempC - 1, 600));
  $('btn-plus').addEventListener('click', () => pick(ctrl.state.customTargetTempC + 1, 600));

  // --- settings sheet ---
  const nameView = $('name-view');
  const nameForm = $<HTMLFormElement>('name-form');
  const nameInput = $<HTMLInputElement>('name-input');
  const hapticsSlider = $<HTMLInputElement>('haptics');
  const brightnessSlider = $<HTMLInputElement>('brightness');
  /** Sliders the user is holding; render() leaves their value alone. */
  const activeSliders = new Set<HTMLInputElement>();

  const showNameForm = (show: boolean) => {
    nameView.hidden = show;
    nameForm.hidden = !show;
    if (show) {
      nameInput.value = ctrl.state.displayName ?? ctrl.state.deviceName ?? '';
      nameInput.focus();
      nameInput.select();
    }
  };
  const openSettings = () => { settings.hidden = false; };
  const closeSettings = () => { settings.hidden = true; showNameForm(false); };

  $('btn-edit-name').addEventListener('click', () => showNameForm(true));
  $('btn-cancel-name').addEventListener('click', () => showNameForm(false));
  nameForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (nameInput.value.trim()) ctrl.setDisplayName(nameInput.value);
    showNameForm(false);
  });

  for (const [slider, apply] of [
    [hapticsSlider, (v: number) => ctrl.setHaptics(v)],
    [brightnessSlider, (v: number) => ctrl.setBrightness(v)],
  ] as const) {
    slider.addEventListener('pointerdown', () => activeSliders.add(slider));
    slider.addEventListener('change', () => {
      activeSliders.delete(slider);
      apply(Number(slider.value));
    });
    slider.addEventListener('blur', () => activeSliders.delete(slider));
  }

  const colorBox = $('color-modes');
  const colorBtns = colorThemes.map((t) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `color-mode ${t.id}`;
    b.innerHTML = `<span class="color-swatch" style="background:${t.swatch}"></span><span>${t.label}</span>`;
    b.setAttribute('aria-label', `${t.label} color mode`);
    b.addEventListener('click', () => ctrl.setColorTheme(t.id));
    colorBox.append(b);
    return { t, b };
  });
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-close-settings').addEventListener('click', closeSettings);
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeSettings(); });

  document.querySelectorAll<HTMLButtonElement>('#unit-seg button').forEach((b) => {
    b.addEventListener('click', () => {
      unit = b.dataset.unit === 'C' ? 'C' : 'F';
      try { localStorage.setItem(UNIT_KEY, unit); } catch { /* ignore */ }
      render();
    });
  });
  $('btn-change-serial').addEventListener('click', () => { closeSettings(); ctrl.forgetSerial(); });
  $('btn-switch').addEventListener('click', () => { closeSettings(); void ctrl.switchDevice(); });
  $('btn-disconnect').addEventListener('click', () => { closeSettings(); ctrl.disconnect(); });

  // --- connect screen text ---
  const pairingSteps: (string | Node)[][] = [
    ['Turn your PAX 3 on by pressing the mouthpiece.'],
    ['Keep shaking your device until blue lights appear. When they do, hit ', em('Connect'), '.'],
  ];
  let lastDetail = '';
  /** Replaces the connect-screen paragraphs (text only, never HTML). */
  function setDetail(paras: (string | (string | Node)[])[], isError = false) {
    const key = JSON.stringify(paras.map((p) => (Array.isArray(p) ? p.map((x) => (typeof x === 'string' ? x : x.textContent)) : p))) + isError;
    if (key === lastDetail) return;
    lastDetail = key;
    connectDetail.replaceChildren(
      ...paras.map((p) => {
        const el = document.createElement('p');
        if (isError) el.className = 'error';
        el.append(...(Array.isArray(p) ? p.map((x) => (typeof x === 'string' ? x : x.cloneNode(true))) : [p]));
        return el;
      }),
    );
  }

  // --- render ---
  function render() {
    const s = ctrl.state;
    const k = s.connection.kind;
    const ready = k === 'ready';
    const busy = k === 'connecting' || k === 'discovering' || k === 'awaitingSerial' || k === 'disconnecting';

    connectPanel.hidden = ready;
    devicePanel.hidden = !ready;
    if (!ready) {
      closeSettings();
      // A pick still waiting to be sent belongs to the connection that just ended; don't let it
      // queue up and go out to the next device.
      if (sendTimer) clearTimeout(sendTimer);
      sendTimer = undefined;
      dragging = false;
      dial.classList.remove('dragging');
    }

    if (!ready) {
      const name = s.deviceName ?? 'your PAX';
      deviceArt.className = `device-art ${busy ? 'busy' : k === 'error' ? 'error' : k === 'needSerial' ? '' : 'idle'}`;
      if (k === 'error') {
        connectTitle.textContent = 'Connection problem';
        setDetail([s.connection.kind === 'error' ? s.connection.message : ''], true);
      } else if (k === 'needSerial') {
        connectTitle.textContent = 'Enter serial number';
        setDetail([`Connected to ${name}.`]);
      } else if (busy) {
        connectTitle.textContent = connectionLabel(s.connection);
        setDetail(['Keep your PAX close by. This takes a few seconds.']);
      } else {
        connectTitle.textContent = 'Shake to pair';
        setDetail(pairingSteps);
      }
      serialForm.hidden = k !== 'needSerial';
      btnConnect.hidden = busy || k === 'needSerial';
      btnConnect.textContent = s.canReconnect ? 'Choose device' : 'Connect';
      btnConnect.classList.toggle('pill-outline', s.canReconnect);
      btnReconnect.hidden = busy || k === 'needSerial' || !s.canReconnect;
      btnReconnect.textContent = `Reconnect${s.deviceName ? ` to ${s.deviceName}` : ''}`;
      btnCancel.hidden = !(busy || k === 'needSerial') || k === 'disconnecting';
      return;
    }

    // Header
    const name = s.displayName ?? s.deviceName ?? 'PAX 3';
    $('device-name').textContent = name;
    $('settings-name').textContent = name;
    const level = s.batteryLevel;
    const h = level === undefined ? 0 : (16 * Math.max(0, Math.min(100, level))) / 100;
    const levelRect = $<SVGRectElement>('battery-level');
    levelRect.setAttribute('height', h.toFixed(1));
    levelRect.setAttribute('y', (5 + 16 - h).toFixed(1));
    $<SVGSVGElement>('battery-icon').classList.toggle('low', level !== undefined && level <= 20);
    $('battery-text').textContent = level === undefined ? '' : `${level}%`;
    const lock = $('lock-icon');
    lock.innerHTML = s.isLocked ? lockIcons.locked : s.isLocked === false ? lockIcons.unlocked : '';
    lock.setAttribute('aria-label', s.isLocked ? 'Locked' : 'Unlocked');
    $('suspect-banner').hidden = !s.serialSuspect;

    // Dial
    const target = s.customTargetTempC;
    const f = frac(target);
    dialFill.setAttribute('d', arc(0, f));
    const [kx, ky] = point(START + SWEEP * f);
    dialKnob.setAttribute('cx', kx.toFixed(2));
    dialKnob.setAttribute('cy', ky.toFixed(2));
    dial.setAttribute('aria-valuenow', String(target));
    dial.setAttribute('aria-valuetext', fmtTemp(target, unit));
    const hs = s.heatingState;
    dialCenter.className = `dial-center ${hs === undefined ? '' : stateClass[hs]}`;

    $('set-temp').textContent = fmtTemp(target, unit, false);
    $('set-unit').textContent = `°${unit}`;
    $<HTMLButtonElement>('btn-minus').disabled = target <= MIN_TEMP_C;
    $<HTMLButtonElement>('btn-plus').disabled = target >= MAX_TEMP_C;
    $('oven-status').textContent = `${hs === undefined ? 'Oven' : ovenLabel[hs]} ${fmtTemp(s.actualTempC, unit, false)}°`;

    // Modes
    for (const { m, b } of modeBtns) b.classList.toggle('selected', s.dynamicMode === m.value);
    const mode = dynamicModes.find((m) => m.value === s.dynamicMode);
    $('mode-desc').innerHTML = mode ? `<strong>${mode.label} mode</strong> ${modeDescriptions[mode.value]}` : '';

    // Settings
    if (!activeSliders.has(hapticsSlider)) hapticsSlider.value = String(s.haptics ?? 100);
    if (!activeSliders.has(brightnessSlider)) brightnessSlider.value = String(s.brightness ?? 100);
    const activeTheme = activeColorTheme(s.uiMode, s.colorTheme);
    for (const { t, b } of colorBtns) {
      b.classList.toggle('selected', activeTheme === t.id);
      b.setAttribute('aria-pressed', String(activeTheme === t.id));
    }
    document.querySelectorAll<HTMLButtonElement>('#unit-seg button').forEach((b) =>
      b.classList.toggle('selected', b.dataset.unit === unit),
    );
    $('info-model').textContent = s.modelNumber ?? '--';
    $('info-firmware').textContent = s.firmwareRevision ?? '--';
    $('info-serial').textContent = s.serialNumber ? `${s.serialNumber}${s.serialFromUser ? ' (entered)' : ''}` : '--';
    $('btn-change-serial').hidden = !s.serialFromUser;
    $('info-pid').textContent = fmtTemp(s.currentTargetTempC, unit);
  }

  ctrl.subscribe(render);
  render();
}

function em(text: string): HTMLElement {
  const e = document.createElement('em');
  e.textContent = text;
  return e;
}

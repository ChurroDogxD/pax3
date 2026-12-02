import './ui/styles.css';
import { PaxController } from './pax/controller';
import { MockTransport, mockScenarios, type MockScenario } from './pax/mock';
import { webBluetoothAvailable, WebBluetoothTransport, type PaxTransport } from './pax/transport';
import { mountApp } from './ui/app';

const params = new URLSearchParams(location.search);
const mockParam = params.get('mock');
const useMock = mockParam !== null;

function showUnsupported(reason?: string) {
  document.getElementById('unsupported')!.hidden = false;
  document.getElementById('app-main')!.hidden = true;
  if (reason) document.getElementById('unsupported-reason')!.textContent = reason;
  document.getElementById('copy-link')!.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    try {
      await navigator.clipboard.writeText(location.href);
      btn.textContent = 'Link copied — paste it into Bluefy';
    } catch {
      btn.textContent = location.href;
    }
  });
}

let transport: PaxTransport | undefined;
if (useMock) {
  const scenario = (mockScenarios as readonly string[]).includes(mockParam!) ? (mockParam as MockScenario) : 'normal';
  transport = new MockTransport(scenario);
} else if (!window.isSecureContext) {
  showUnsupported('Web Bluetooth needs a secure (https://) page. Open the https link to this app instead.');
} else if (!webBluetoothAvailable()) {
  showUnsupported();
} else {
  transport = new WebBluetoothTransport();
}

if (transport) {
  const ctrl = new PaxController(transport);
  mountApp(ctrl);
  document.addEventListener('visibilitychange', () => ctrl.setVisible(document.visibilityState === 'visible'));
  // Expose for debugging from the console.
  (window as unknown as { pax: PaxController }).pax = ctrl;
}

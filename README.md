# P3 Web

A personal-use web app to monitor and control a PAX 3 vaporizer over Bluetooth, from an
iPhone using the **Bluefy** browser (free on the App Store). No Xcode or sideloading needed.

It's a TypeScript port of the BLE layer in
[LeeRodney/pax3-controller](https://github.com/LeeRodney/pax3-controller) (SwiftUI/CoreBluetooth).
See that repo's `protocol-notes.md` for how the protocol works.

> **Disclaimer**: Independent personal tool. Not affiliated with, endorsed by, or connected to
> PAX Labs. PAX® is a registered trademark of PAX Labs. Contains no PAX branding, logos or
> proprietary assets.

## Using it on iPhone

1. Install **Bluefy** from the App Store. Safari can't do this because iOS Safari has no Web Bluetooth.
2. In Bluefy, open the app's URL (https://churrodogxd.github.io/pax3/).
3. Make sure the PAX 3 is on and **not connected to another phone** (close the PAX app).
4. Tap **Connect** and pick the PAX from Bluefy's list.

You get live oven temperature, set point and PID target, heating state, battery, lock state, the 4
PAX 3 presets (182/193/204/215 °C ≈ 360/380/400/420 °F) plus a custom slider (182–215 °C),
and the five heating modes (Standard, Boost, Efficiency, Stealth, Flavor).

The gear icon opens settings: rename the device, haptics strength, LED brightness, LED color mode
(Default, Ocean, Sunset, Mars), °F/°C, device info, Switch devices and Disconnect.

Byte formats for brightness, haptics, color themes and the Bluefy write fallback come from
[evertonstz/pax-romana](https://github.com/evertonstz/pax-romana) and
[spoole50/pax3-explorer](https://github.com/spoole50/pax3-explorer). Haptics and renaming haven't
been confirmed on a real PAX 3 yet.

### If it asks for the serial number

The app needs the PAX's serial number to work out the encryption key. Some browsers block
pages from reading the serial characteristic (`0x2A25` is on Chrome's Web Bluetooth blocklist).
If that happens, type the serial number. It's printed on the device or box and is shown in the
official PAX app. The app remembers it for that device. If you entered it wrong, the app warns
that packets aren't decoding and lets you re-enter it.

## Development

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # Vitest: crypto vectors (from the Swift repo, made with OpenSSL) + controller tests
npm run build      # static site in dist/
```

Add `?mock` to the URL to use a simulated PAX 3 with no hardware, e.g.
`http://localhost:5173/?mock`. Scenarios: `?mock=serialError`, `?mock=longName`,
`?mock=unreachable`, `?mock=dropAfterReady`.

Web Bluetooth only works on `https://` or `localhost`. To test on a phone against your dev
server, you need an HTTPS tunnel, or you can just deploy.

### Layout

| File | Port of | What it does |
|------|---------|--------------|
| `src/pax/protocol.ts` | `PaxProtocol.swift` | UUIDs, message types, command builders, parsers |
| `src/pax/crypto.ts` | `PaxCrypto` | Key derivation (AES-ECB), packet AES-OFB, all built on WebCrypto AES-CBC |
| `src/pax/transport.ts` | `BluetoothManager.swift` | Web Bluetooth GATT, serialized op queue, notify → read |
| `src/pax/controller.ts` | `PaxDeviceViewModel.swift` | Handshake state machine, 15 s timeout, 3 s polling, packet decoding |
| `src/pax/mock.ts` | `MockPaxTransport.swift` | Simulated PAX 3 speaking the real encrypted protocol |
| `src/ui/app.ts` | `DeviceView.swift` etc. | Mobile UI |

## Deploying (GitHub Pages)

`.github/workflows/deploy.yml` tests, builds and deploys on every push to `main`. One-time setup:
in the repo, go to **Settings → Pages → Source** and pick **GitHub Actions**.

## License

GPL-3.0, the same license as the source project.

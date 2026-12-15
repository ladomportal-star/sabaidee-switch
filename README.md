# Sabaidee Switch

An ESP32 firmware plus a web flasher, inspired by [lnbits/bitcoinSwitch](https://github.com/lnbits/bitcoinSwitch) but **without the bitcoinSwitch extension**.

When a Lightning payment reaches your LNbits wallet, the ESP32 switches a GPIO on (bubble machine, light, relay, motor…).

## How it works without the extension

LNbits core pushes every payment of a wallet to a websocket:

```
wss://<your-lnbits>/api/v1/ws/<invoice key>
```

The message looks like `{"wallet_balance": 1234, "payment": {"amount": 21000, "status": "success", "memo": "...", ...}}` (amount in millisats).
The firmware connects to that socket, ignores outgoing/pending/duplicate payments, and switches the output on when an incoming payment is at least your price.

You only need a normal LNbits wallet with the Pay Links extension. Pay Link payments carry the link id, so each device reacts only to its own Pay Link.

## Folder layout

```
firmware/                PlatformIO project (ESP32, Arduino framework)
  src/main.cpp
site/                    the flasher website (static, no build step)
  index.html, app.js
  vendor/                esptool-js 0.7.1 and qrcode-generator, bundled locally
  firmware/              filled by GitHub Actions (manifest.json + merged .bin)
.github/workflows/build.yml   builds the firmware and publishes the site to GitHub Pages
```

## Put it online (GitHub Pages, free)

1. Create a new GitHub repository and push this folder to the `main` branch.
2. In the repo go to **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Open the **Actions** tab. The “Build firmware and publish flasher” run compiles the firmware (about 3–5 minutes the first time).
4. Your flasher is live at `https://<your-github-name>.github.io/<repo-name>/`.

Every push to `main` rebuilds. Pushing a tag such as `v1.0.1` also attaches the `.bin` to a GitHub Release.
To use your own domain, add it under Settings → Pages (Web Serial needs HTTPS, which Pages gives you).

## Using the flasher (3 steps, nothing to download)

Use Chrome or Edge on a computer.

1. **Your LNbits Pay Link**: enter your LNbits server and the wallet’s **Invoice/read key**, press **Load my Pay Links**, and pick the Pay Link that should switch the device on.
   The page shows the Pay Link’s QR and can **download a printable QR** to stick on the device. If someone pastes an admin key, the page refuses it.
2. **Your device**: Wi-Fi name and password, output pin, and how many seconds to switch on.
3. **Connect & set up ESP32**: one button does everything:
   - connects over USB,
   - installs the firmware, or skips this if the board already has the latest version,
   - saves the settings,
   - reboots and waits until the ESP32 is on Wi-Fi and listening to LNbits.

   For the next board, press **Set up another ESP32**.

The ESP32 only reacts to payments from the chosen Pay Link. LNbits tags those payments with `extra.link = <pay link id>`.
That means several devices can share one wallet, with one Pay Link each.
If the Pay Link is priced in sats and “Pay more = run longer” is on, paying 2× the link minimum runs 2× as long.

## Sharing it with other people

The site is static, with no server, so it is safe to make public. Each person uses their own LNbits and Wi-Fi.
Secrets go only to their ESP32 over USB, and to their own LNbits server when the page loads their Pay Links.
The browser remembers the server, Wi-Fi name and choices, but never the password or the key.

### Settings stored on the ESP32 (`/switch.json`)

| Key | Meaning |
|---|---|
| `ssid`, `password` | Wi-Fi |
| `host`, `port`, `ssl`, `inkey` | LNbits server and invoice/read key |
| `link` | Pay Link id. Only its payments trigger. Empty means any incoming payment |
| `pin`, `activeLow` | output GPIO |
| `onMs`, `perUnit`, `minSats`, `maxMs` | run time, “pay more = run longer” (per `minSats`), upper limit |
| `memo` | optional memo text filter |

## Wiring a bubble toy

Never drive the motor from the GPIO pin directly. Use a logic-level N-MOSFET (AO3400, IRLZ44N) or a relay module:

```
GPIO13 ──[220Ω]── MOSFET gate      (add 100k gate → GND)
toy battery + ── motor + ; motor − ── MOSFET drain ; MOSFET source ── battery − ── ESP32 GND
flyback diode (1N5819) across the motor, stripe to battery +
```

## Serial protocol (115200 baud)

The device enters settings mode if it receives any byte in the first 3 s after reset, or if no valid settings exist.

| Command | Reply |
|---|---|
| `/ping` | `/pong` (settings mode) or `/pong-run` (running) |
| `/info` | `/info {"name","version","chip"}` |
| `/config-read` | `/config {...}` |
| `/config-clear` then `/config-append <json chunk>` … then `/config-save` | `/ok …` or `/error <reason>` |
| `/test <pin> <ms> <activeLow 0/1>` | `/ok test` |
| `/reboot` | restarts into normal mode |

## Build locally

```
pip install platformio
cd firmware && pio run           # build
pio run -t upload && pio device monitor
```

## License

MIT (see `LICENSE`). Change the copyright line if you publish under another name.

## Credits

Idea and serial-config approach from LNbits bitcoinSwitch (MIT). Flashing by Espressif esptool-js (Apache-2.0). QR codes by qrcode-generator (MIT).

# Sabaidee Switch

An ESP32 firmware plus a web flasher, inspired by [lnbits/bitcoinSwitch](https://github.com/lnbits/bitcoinSwitch) but **without the bitcoinSwitch extension**.

When a Lightning payment reaches your LNbits wallet, the ESP32 switches a GPIO on (bubble machine, light, relay, motor…).

## How it works (no keys, no extension)

1. You create a Lightning Address with the LNbits **Pay Links** extension (a Pay Link with a username).
2. The flasher looks up the address (`/.well-known/lnurlp/<name>`) and finds your LNbits server.
   It then makes a secret webhook URL:
   `https://<your-lnbits>/api/v1/ws/<secret channel>?data=pay:<username>`
3. You paste that URL once into the Pay Link’s **Advanced options → Webhook URL**.
4. On every payment LNbits calls the webhook. This is LNbits’ own core websocket channel, so it sends `pay:<username>` to everyone listening on `<secret channel>`.
5. The ESP32 listens on `wss://<your-lnbits>/api/v1/ws/<secret channel>` and switches on the GPIO for that username.

**Several choices per ESP32:** up to 8 Lightning Addresses, each with its own GPIO pin and run time (for example a vending machine).
All choices share one secret channel, and the webhook `data` tells the ESP32 which choice was paid. A plain `paid` message switches the first choice.

No invoice or admin key is stored on the ESP32 or in the browser. Keep the webhook URL private: anyone who knows the channel can send `paid` to it.
The firmware still supports the older invoice-key mode (`inkey` in the settings) for people who prefer it.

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

## Using the flasher (3 steps)

Use Chrome or Edge on a computer.

1. **What people can pay for**: add one choice per product: a Lightning Address, a GPIO pin and the seconds to stay on (up to 8). Press **Check** on each. The page shows the payment QR, which you can download as a printable PNG.
   It also shows the webhook URL. Paste that URL once into the Pay Link in LNbits.
2. **Your device**: Wi-Fi name and password.
3. **Connect & set up ESP32**: one button does everything:
   - connects over USB,
   - installs or updates the firmware,
   - saves the settings,
   - waits until the ESP32 is on Wi-Fi and listening.

   **Send a test signal** switches the device without paying. **Set up another ESP32** repeats the setup for the next board.

The browser remembers the address and its webhook URL. Setting up again, or setting up a second board for the same address, reuses the same channel, so you don't have to edit the Pay Link again.

## Sharing it with other people

The site is static, with no server, so it is safe to make public. Each person uses their own Lightning Address and Wi-Fi.
No LNbits keys are needed. The Wi-Fi password goes only to their ESP32 over USB.

### Settings stored on the ESP32 (`/switch.json`)

| Key | Meaning |
|---|---|
| `ssid`, `password` | Wi-Fi |
| `host`, `port`, `ssl` | LNbits server |
| `channel` | secret websocket channel that the Pay Link webhook posts `paid` to (Lightning Address mode) |
| `inkey`, `link` | older mode: invoice/read key, optionally limited to one Pay Link id |
| `address` | the Lightning Address, for display only |
| `outputs` | list of choices: `{key, pin, onMs, addr}`, where `key` is the Pay Link username |
| `pin`, `activeLow` | single-output mode GPIO; `activeLow` applies to all outputs |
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

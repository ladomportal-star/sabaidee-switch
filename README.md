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

That means you only need a normal LNbits wallet. To give people a fixed QR code, use a Lightning Address or LNURL-pay link that pays into that wallet. Use a separate wallet for each device, or the memo filter.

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

## Sharing it with other people

The site is safe to make public: it is static, has no server and no database, and stores nothing about other users.
Each person enters **their own** Wi-Fi and **their own** LNbits server and invoice key. These go only to their ESP32 over USB.
The key is also sent to their own LNbits server when they press “Check server and key” or “Create test invoice”.
The page remembers non-secret fields (server, pin, price…) in that browser’s local storage. It never stores the Wi-Fi password or the key.

“Check server and key” warns if someone pastes an **admin** key by mistake (LNbits only returns a wallet `id` for admin keys).

## Setting up many boards

1. Fill in step 3 once, then **Export settings file** to reuse it later. The file contains the Wi-Fi password and key, so keep it private.
2. Tick **“Setting up many boards”** in step 2.
3. For each board: plug in → **Connect** → **Install**. The page flashes, saves the settings, starts the device, and counts the boards.
   Then press **Disconnect** and plug in the next board.

If several boards use **one wallet**, each one sees every payment. Give each board its own wallet, or its own Pay Link description (`Bubbles 1`, `Bubbles 2`…) and change the memo filter before installing each board.

## Using the flasher

Use Chrome or Edge on a computer.

1. **Connect**: pick the ESP32’s USB port.
2. **Install firmware**: writes one merged image at 0x0. Tick “Erase everything first” for a clean start.
3. **Settings**: Wi-Fi, LNbits server, invoice/read key, output pin, price, run time. “Test output” pulses the pin so you can check the wiring. “Save to device” stores the settings in the ESP32’s flash (LittleFS, `/switch.json`).
4. **Start device**: restarts into normal mode. “Create test invoice” makes an invoice through the LNbits API and shows a QR code. Pay it and watch the output switch on.

### Settings

| Setting | Meaning |
|---|---|
| Price in sats | Smaller payments are ignored |
| Switch on for | Seconds the output stays on |
| If someone pays more | *Same time*, or *longer* = time × (paid ÷ price) |
| Longest run | Upper limit for one run, including stacked payments |
| Memo filter | Only react if the payment memo contains this text (case-insensitive) |
| Active LOW | Tick for relay boards that switch on when the pin is LOW |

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

# Sabaidee Switch

An ESP32 firmware plus a web flasher, inspired by [lnbits/bitcoinSwitch](https://github.com/lnbits/bitcoinSwitch) but **without the bitcoinSwitch extension**.

When a Lightning payment reaches your LNbits wallet, the ESP32 switches a GPIO on (bubble machine, light, relay, motor…).

## How it works

1. You create a Lightning Address with the LNbits **Pay Links** extension (a Pay Link with a username).
2. On the flasher you enter that Lightning Address and the **Invoice/read key** of the same wallet. The page checks that:
   - the address belongs to that wallet,
   - the key is not an admin key.
3. The ESP32 connects to LNbits’ own wallet websocket: `wss://<your-lnbits>/api/v1/ws/<invoice key>`.
   LNbits sends every payment of the wallet there, including the amount and `extra.link = <pay link id>`.
4. The ESP32 switches on only for successful incoming payments from that Pay Link.
   With “Pay more = run longer”, paying 3× the address minimum runs 3× as long, up to the longest-run limit.

The invoice/read key can receive and read, never spend. It is stored on the ESP32 only, not in the browser.

**Why not a webhook?** An earlier version made the Pay Link webhook post to LNbits’ own `/api/v1/ws/<channel>`.
Since **LNbits v1.7.0** (Nov 2026), outgoing webhooks to the same server are blocked ("Requests to this server are not allowed"), so that method no longer works.
The wallet websocket is internal to LNbits and works on every version.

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

1. **Your Lightning Address**: enter the address and the wallet’s Invoice/read key, then press **Check**.
   The page shows the payment QR, which you can download as a printable PNG.
2. **Your device**: Wi-Fi, output pin and seconds. Advanced has: active-LOW relay, pay more = run longer, longest run, and always reinstall.
3. **Connect & set up ESP32**: connects, installs or updates the firmware, saves the settings, and waits until the ESP32 is online.
   If Wi-Fi fails, it shows why, for example “network not found – 5 GHz hotspot?” or “wrong password”.

## Sharing it with other people

The site is static, with no server, so it is safe to make public. Each person uses their own Lightning Address, invoice/read key and Wi-Fi.
The Wi-Fi password and key go only to their ESP32 over USB, and the key to their own LNbits server for the check.

### Settings stored on the ESP32 (`/switch.json`)

| Key | Meaning |
|---|---|
| `ssid`, `password` | Wi-Fi |
| `host`, `port`, `ssl` | LNbits server |
| `channel` | old webhook mode (blocked by LNbits v1.7+); empty in the key method |
| `inkey`, `link` | invoice/read key, and the Pay Link id whose payments trigger |
| `address` | the Lightning Address, for display only |
| `pin`, `activeLow` | output GPIO |
| `onMs`, `perUnit`, `minSats`, `maxMs` | run time, “pay more = run longer” (per `minSats`), upper limit |
| `memo` | optional memo text filter |

## Change the Wi-Fi without a computer

**Switch / Soundbox:**
1. Open the setup hotspot. It opens by itself when the saved Wi-Fi doesn't connect or is lost for 30 seconds, or you can hold **BOOT** for 3 s.
2. The ESP32 opens the Wi-Fi hotspot `Sabaidee-Switch-XXXX` / `Sabaidee-Soundbox-XXXX`. The LED blinks fast and the soundbox chimes twice.
3. Join it with a phone. A setup page opens (captive portal, or `http://192.168.4.1`).
4. Pick the network, type the password and save. The device restarts.

- **The page also changes** the switch time and minimum sats (Switch) or the volume (Soundbox). Leave the password empty to keep it. The key and Lightning Address are never shown or changed.
- **The hotspot closes itself** when the old Wi-Fi works again and no phone is connected, and it restarts after 10 minutes.

**LNPoS:**
1. On the keypad, open Settings → PIN → **4 WIFI**.
2. The screen shows the hotspot name `LNPoS-XXXX`. Join it with a phone; the same kind of page updates `config_wifi_ssid`/`config_wifi_password` in `elements.json`.
3. Press **\*** on the keypad to cancel.

## Soundbox (says payments out loud in Lao)

Pick the **🔊 Soundbox** tab on the website (or open `…/#soundbox`). Setup is the same: Lightning Address and invoice/read key, Wi-Fi, then one button.
Instead of a relay, the ESP32 speaks through a MAX98357A I2S amplifier. Every payment to the address plays a chime and then, for example, “ໄດ້ຮັບ ສອງພັນຫ້າຮ້ອຍ ແຊັດ” (received 2,500 sats).
On power-up it says “ພ້ອມຮັບເງິນແລ້ວ” once it is connected.

| ESP32 | MAX98357A |
|---|---|
| G25 | LRC |
| G26 | BCLK |
| G22 | DIN |
| GND | GND |
| 3V3 | VIN |

GAIN and SD stay unconnected. Use a 4–8 Ω, 3 W speaker.
The MAX98357A runs on 3.3 V or 5 V; on 5 V (V5) it plays louder.

- **Firmware:** the `soundbox` PlatformIO env (`-DSOUNDBOX`, `huge_app.csv` partitions), built next to the relay firmware. The website installs the right one for the chosen tab.
- **Lao numbers:** `firmware/src/lao_number.h`, which follows standard Lao reading (25,000 = ຊາວຫ້າພັນ, 101 = ໜຶ່ງຮ້ອຍເອັດ).
- **Voice:** 20 word clips, woman’s voice “keomany” from [SiangMuan](https://siangmuan.com), stored in `firmware/voice/lo_keomany/`.
  `python3 tools/make_voice.py firmware/voice/lo_keomany` turns them into `firmware/src/voice_lo.h` (16 kHz, about 350 KB).
- **Several payments at once:** they are queued and announced one after another (up to 8).

## LNPoS / ATM

The **🧾 LNPoS / ATM** tab (`…/#lnpos`) installs and configures the official LNbits [LNPoS](https://github.com/lnbits/LNPoS) firmware (MIT).
The GitHub build downloads release v1.0.0 unchanged and packages it as one image.
Hardware: a LilyGO T-Display (ESP32) with the LilyGO keypad, i.e. the LNPoS kit.

| Mode on the device | What the website needs |
|---|---|
| Online PoS | LNbits server + invoice/read key (step 1), Wi-Fi, currency (LAK by default) |
| Offline PoS | the string from the LNbits **LNPoS** extension (no Wi-Fi needed) |
| ATM | the string from the LNbits **FOSSA** extension, opened with the PIN |
| OnChain | an xPub (Advanced) |

The firmware is the official LNbits LNPoS source (pinned commit) with one patch, `lnpos/patch_lnpos.py`:
- **Settings → 3 CURRENCY:** pick from up to 4 currencies chosen on the website (`config_currencies`, e.g. `LAK,USD,sat`). The choice is remembered, and decimals follow the currency.
- **Settings → 4 WIFI:** change the Wi-Fi from a phone.
- **5 seconds** to press the key on the Settings screen, instead of 2.
- **Online PoS fixes:**
  - The exchange rate is kept as a decimal. Before, 1 LAK was rounded to 0 sats, so every kip sale became 0 sats.
  - LNbits replies are read with HTTP/1.0, so a chunked reply can't break them.
  - The payment check sends the invoice key.
  - At start-up the LNPoS waits up to 20 s for Wi-Fi instead of 3 s.

- **QR brightness:** keys **1** (brighter) / **4** (dimmer) on any QR screen. The keys are shown on screen, and the level is remembered after restart.
- **Turn off:** press **0** in the main menu, then **#** to confirm. Only a real key press turns it on again (the official wake pin floated, so moving the device woke it). It also sleeps by itself after 30 s without use on battery.
- **ATM shows when the sats were taken.** With Wi-Fi, the LNPoS checks LNbits every 3 s while the withdraw QR is on screen. When LNbits answers "already claimed", it shows **WITHDRAWN** and the amount, then returns to the amount screen. Without Wi-Fi, press **\*** when done, as before.
- **ATM currency choice:** create one **FOSSA** device per currency in LNbits (e.g. LAK and USD, up to 4), then press **Check** on the website. After the PIN, the ATM asks **WITHDRAW IN** (\* next, # select). Works offline, because each device has its own secret and currency.
- **Offline PoS hides while Wi-Fi works**, because Online PoS is used then. It comes back by itself when there's no Wi-Fi.

**ATM / Offline PoS strings:** pressing **Check** reads your devices from the LNbits **FOSSA** (ATM) and **LNPoS** (Offline PoS) extensions with the invoice key and fills the strings in. Creating a device needs the admin key, so create it once in LNbits first. The ATM menu only appears on the LNPoS when an ATM string is saved.

Setup:
1. **Connect & set up LNPoS** installs the firmware (optional). The page then asks you to open Settings on the keypad, enter the PIN, and press **1** within 5 seconds for **USB Config**.
2. The page writes `elements.json` with the same names as the official installer. It reads the file back to check it, then restarts the LNPoS.

The PIN (4–6 digits) protects Settings and the ATM.

## Wiring (relay module)

```
ESP32 VIN/5V ── relay VCC
ESP32 GND    ── relay GND
ESP32 GPIO   ── relay IN
device power + ── relay COM ; relay NO ── device + ; device − ── device power −
```

If the device runs all the time and stops when someone pays, tick “active LOW” under Advanced.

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

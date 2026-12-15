import { ESPLoader, Transport } from "./vendor/esptool.js";
import qrcode from "./vendor/qrcode.mjs";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Output pins that are safe on a classic ESP32 (first ones are best).
const PINS = [
  [13, "recommended"], [25, ""], [26, ""], [27, ""], [32, ""], [33, ""],
  [4, ""], [5, ""], [14, ""], [16, ""], [17, ""], [18, ""], [19, ""], [21, ""],
  [22, ""], [23, ""], [2, "on-board LED"],
];
const PREFS_KEY = "sabaideeSwitch.prefs.v2";
const REMEMBER = ["lnaddr", "ssid", "pin", "onSec", "maxSec", "activeLow", "perUnit", "volume", "lnserver", "lncurrency", "mempool"];
const MODE_KEY = PREFS_KEY + ".mode";
let mode = "switch"; // "switch" or "soundbox"
const FW_NAMES = { switch: "Sabaidee Switch", soundbox: "Sabaidee Soundbox" };

function setMode(m) {
  mode = ["soundbox", "lnpos"].includes(m) ? m : "switch";
  for (const x of ["switch", "soundbox", "lnpos"]) document.body.classList.toggle("mode-" + x, mode === x);
  for (const b of document.querySelectorAll(".modes .mode")) b.classList.toggle("on", b.dataset.mode === mode);
  $("modeTitle").textContent = { switch: "Switch", soundbox: "Soundbox", lnpos: "LNPoS" }[mode];
  document.title = {
    switch: "Sabaidee Switch – turn anything on with Bitcoin Lightning",
    soundbox: "Sabaidee Soundbox – say Lightning payments out loud",
    lnpos: "Sabaidee LNPoS – Lightning point of sale and ATM",
  }[mode];
  setStatus("addrStatus", "");
  try { localStorage.setItem(MODE_KEY, mode); } catch {}
  if (location.hash !== "#" + mode) history.replaceState(null, "", "#" + mode);
  showFwInfo();
}

function showFwInfo() {
  if (!manifest) return;
  if (mode === "lnpos") {
    const b = manifest.builds.find((x) => x.variant === "lnpos");
    setStatus("fwInfo", b ? (b.version || "LNPoS") + " (official LNbits LNPoS + currency setting)" : "LNPoS firmware not published yet", b ? "" : "bad");
  } else setStatus("fwInfo", "Firmware " + manifest.version);
}

let port = null;
let link = null;
let manifest = null;
let busy = false;
let payLinks = [];

// ------------------------------------------------------------------ log + status

const logEl = $("log");
function log(text, cls = "") {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = text;
  logEl.appendChild(line);
  while (logEl.childNodes.length > 800) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}
function setStatus(id, text, kind = "") {
  const el = $(id);
  el.textContent = text;
  el.className = "status" + (kind ? " " + kind : "");
}
function stepState(name, state, note = "") {
  const li = document.querySelector(`.steps li[data-s="${name}"]`);
  li.className = state;
  const base = li.dataset.label || (li.dataset.label = li.textContent);
  li.innerHTML = "";
  li.append(base);
  if (note) {
    const s = document.createElement("small");
    s.textContent = " – " + note;
    li.append(s);
  }
}
function resetSteps() {
  for (const li of document.querySelectorAll("#steps li")) stepState(li.dataset.s, "");
  $("doneBox").classList.remove("show");
  $("flashProgress").classList.remove("show");
}

// ------------------------------------------------------------------ serial link (115200 text mode)

class SerialLink {
  constructor(port) {
    this.port = port;
    this.buf = "";
    this.waiters = [];
    this.reading = false;
    this.reader = null;
  }
  async open() {
    await this.port.open({ baudRate: 115200 });
    this.reading = true;
    this.loop = this.readLoop();
  }
  async readLoop() {
    const decoder = new TextDecoder();
    while (this.reading && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.onData(decoder.decode(value, { stream: true }));
        }
      } catch (e) {
        if (this.reading) log("Serial read error: " + e.message, "err");
      } finally {
        this.reader.releaseLock();
        this.reader = null;
      }
    }
  }
  onData(text) {
    this.buf += text;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      this.onLine(line);
    }
    if (this.buf.length > 4000) this.buf = "";
  }
  onLine(line) {
    if (!line.trim()) return;
    const quiet = line === "/pong" || line === "/pong-run" || line === "/ok append";
    if (!quiet) {
      let cls = "";
      if (line.startsWith("[pay]") || line.startsWith("[out]")) cls = "pay";
      else if (line.startsWith("/error") || /error|fail|invalid/i.test(line)) cls = "err";
      log(line.startsWith("/config ") ? "/config (settings received)" : line, cls);
    }
    for (const w of [...this.waiters]) {
      if (w.test(line)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(line);
      }
    }
  }
  waitFor(test, timeout) {
    return new Promise((resolve, reject) => {
      const w = { test, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) {
          this.waiters.splice(k, 1);
          reject(new Error("timeout"));
        }
      }, timeout);
    });
  }
  async write(text) {
    const writer = this.port.writable.getWriter();
    try {
      await writer.write(new TextEncoder().encode(text));
    } finally {
      writer.releaseLock();
    }
  }
  async command(cmd, test, timeout = 3000) {
    const reply = this.waitFor(test, timeout);
    await this.write(cmd + "\n");
    return reply;
  }
  async reset() {
    // Classic auto-reset circuit: RTS pulls EN low, DTR low keeps GPIO0 high (normal boot).
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(120);
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
  }
  async close() {
    this.reading = false;
    if (this.reader) {
      try { await this.reader.cancel(); } catch {}
    }
    try { await this.loop; } catch {}
    try { await this.port.close(); } catch {}
  }
}

async function openLink() {
  link = new SerialLink(port);
  await link.open();
}
async function closeLink() {
  if (link) await link.close();
  link = null;
}

const isReply = (ok) => (l) => l === ok || l.startsWith("/error");
function checkReply(line) {
  if (line.startsWith("/error")) throw new Error(line.replace("/error ", "ESP32 says: "));
  return line;
}

// Put the device in setup mode (reboots it if it is running). Returns false if it never answers.
async function enterSetupMode(waitMs = 9000) {
  try {
    await link.command("/ping", (l) => l === "/pong", 700);
    return true;
  } catch {}
  await link.reset();
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    try {
      await link.command("/ping", (l) => l === "/pong", 350);
      await sleep(300); // let extra /pong replies drain
      return true;
    } catch {}
  }
  return false;
}
async function requireSetupMode() {
  if (!(await enterSetupMode())) {
    throw new Error("The ESP32 didn't answer. Press the EN/RST button on the board and try again.");
  }
}

// ------------------------------------------------------------------ Lightning Address + invoice key

let addrInfo = null; // resolved and verified Lightning Address

// LNURL = bech32("lnurl", url bytes), as wallets expect in a QR code
const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32(hrp, bytes) {
  const words = [];
  let acc = 0, bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31); }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const poly = (vals) => {
    let chk = 1;
    for (const v of vals) {
      const top = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= G[i];
    }
    return chk;
  };
  const hx = [...hrp].map((c) => c.charCodeAt(0));
  const pm = poly([...hx.map((c) => c >> 5), 0, ...hx.map((c) => c & 31), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const cs = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...words, ...cs].map((d) => B32[d]).join("");
}

async function lnbitsGet(base, path, key, timeoutMs = 15000) {
  let res;
  try {
    res = await fetch(base + path, { headers: { "X-Api-Key": key }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new Error(`Could not reach ${new URL(base).host}.`);
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 404) throw new Error("not-found");
  if (res.status === 401 || res.status === 403) throw new Error("That key is not valid on " + new URL(base).host + ".");
  if (!res.ok) throw new Error("LNbits: " + (body.detail || "error " + res.status));
  return body;
}

async function checkAddress() {
  addrInfo = null;
  $("linkCard").classList.remove("show");

  // 1. Lightning Address -> LNbits server + Pay Link id
  const addr = $("lnaddr").value.trim().toLowerCase();
  const m = addr.match(/^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?)$/);
  if (!m) throw new Error("That doesn’t look like a Lightning Address (name@domain).");
  const key = $("inkey").value.trim();
  if (!/^[0-9a-f]{32}$/i.test(key)) throw new Error("Paste the wallet’s Invoice/read key (32 characters) too.");
  const [, user, domain] = m;
  const wellKnown = `https://${domain}/.well-known/lnurlp/${user}`;
  setStatus("addrStatus", "Checking address…");
  let res, j;
  try {
    res = await fetch(wellKnown);
    j = await res.json();
  } catch {
    throw new Error(`Could not reach ${domain}. Check the address.`);
  }
  if (!res.ok || j.status === "ERROR") throw new Error(j.reason || "This Lightning Address was not found.");
  const cb = new URL(j.callback);
  const cbm = cb.pathname.match(/^(.*)\/lnurlp\/api\/v1\/lnurl\/cb\/([^/]+)/);
  if (!cbm) throw new Error("This address isn’t an LNbits Pay Link. Create it in your LNbits Pay Links extension.");
  const base = cb.origin + cbm[1];
  const linkId = cbm[2];

  // 2. the key: must be an invoice/read key of the wallet that owns this Pay Link
  setStatus("addrStatus", "Checking key…");
  const wallet = await lnbitsGet(base, "/api/v1/wallet", key);
  if (wallet.id) throw new Error("That is an ADMIN key – it can spend your sats. Use the Invoice/read key instead.");
  let links;
  try {
    links = await lnbitsGet(base, "/lnurlp/api/v1/links", key);
  } catch (e) {
    if (e.message === "not-found") throw new Error("The Pay Links extension is not enabled for this wallet.");
    throw e;
  }
  const link = links.find((l) => l.id === linkId);
  if (!link) throw new Error(`This key belongs to wallet “${wallet.name}”, but ${addr} pays into a different wallet. Use the key of the wallet that has this Pay Link.`);

  addrInfo = {
    addr, base, linkId, key,
    walletName: wallet.name,
    min: Math.ceil(j.minSendable / 1000), max: Math.floor(j.maxSendable / 1000),
    fiat: !!link.currency,
    lnurl: bech32("lnurl", new TextEncoder().encode(wellKnown)).toUpperCase(),
  };
  $("linkQr").src = makeQr("lightning:" + addrInfo.lnurl).createDataURL(5, 0);
  $("linkTitle").textContent = addr;
  $("linkInfo").textContent = `${amountText()} · wallet “${wallet.name}” on ${new URL(base).host} · print this QR and stick it on your device`;
  $("linkCard").classList.add("show");
  setStatus("addrStatus", "OK – address and key match", "ok");
}

function amountText() {
  if (!addrInfo) return "";
  return addrInfo.min === addrInfo.max ? `${addrInfo.min} sats` : `${addrInfo.min.toLocaleString()}–${addrInfo.max.toLocaleString()} sats`;
}
function makeQr(text) {
  const qr = qrcode(0, "M");
  qr.addData(text.toUpperCase(), "Alphanumeric");
  qr.make();
  return qr;
}

function downloadPrintable() {
  if (!addrInfo) return;
  const qr = makeQr("lightning:" + addrInfo.lnurl);
  const n = qr.getModuleCount();
  const W = 800, size = 640, cell = Math.floor(size / (n + 8)), q = cell * n, H = 150 + q + 190;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, W, H);
  g.fillStyle = "#f2a900";
  g.fillRect(0, 0, W, 18);
  g.fillStyle = "#1d1b18";
  g.textAlign = "center";
  g.font = "700 44px system-ui, 'Noto Sans Lao', sans-serif";
  g.fillText("Pay with Bitcoin ⚡", W / 2, 100);
  const x0 = (W - q) / 2, y0 = 150;
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) g.fillRect(x0 + k * cell, y0 + r * cell, cell, cell);
  g.font = "600 34px system-ui, sans-serif";
  g.fillText(addrInfo.addr, W / 2, y0 + q + 80);
  g.font = "400 30px system-ui, sans-serif";
  g.fillStyle = "#6b655c";
  g.fillText(amountText() + " · Lightning Network", W / 2, y0 + q + 130);
  c.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `qr-${addrInfo.addr.replace(/[^a-z0-9]+/g, "-")}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, "image/png");
}

// ------------------------------------------------------------------ settings

function buildConfig() {
  const num = (id) => Number($(id).value);
  if (!addrInfo || addrInfo.key !== $("inkey").value.trim() || addrInfo.addr !== $("lnaddr").value.trim().toLowerCase()) {
    throw new Error("Step 1: enter your Lightning Address and invoice/read key, then press “Check”.");
  }
  $("ssid").value = $("ssid").value.trim(); // a stray space makes the network "not found"
  if (!$("ssid").value) throw new Error("Step 2: enter the Wi-Fi name.");
  const sound = mode === "soundbox";
  const onMs = sound ? 5000 : Math.round(num("onSec") * 1000);
  if (!(onMs > 0)) throw new Error("Step 2: “Switch on for” must be more than 0 seconds.");
  const u = new URL(addrInfo.base);
  // "Pay more = run longer" counts in units of the address' minimum (only for sats-priced links).
  const price = addrInfo.fiat ? 1 : Math.max(1, addrInfo.min);
  return {
    ssid: $("ssid").value,
    password: $("password").value,
    host: u.hostname,
    port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
    ssl: u.protocol === "https:",
    inkey: addrInfo.key,
    link: addrInfo.linkId,
    channel: "",
    pin: sound ? 13 : num("pin"),
    activeLow: sound ? false : $("activeLow").checked,
    minSats: sound ? 1 : price,
    onMs,
    perUnit: sound ? false : $("perUnit").checked && !addrInfo.fiat,
    volume: num("volume"),
    maxMs: Math.max(onMs, Math.round(num("maxSec") * 1000)),
    memo: "",
    address: addrInfo.addr,
  };
}

function savePrefs() {
  try {
    const p = {};
    for (const id of REMEMBER) {
      const el = $(id);
      p[id] = el.type === "checkbox" ? el.checked : el.value;
    }
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {}
}
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    for (const [id, v] of Object.entries(p)) {
      const el = $(id);
      if (!el) continue;
      if (el.type === "checkbox") el.checked = !!v;
      else el.value = v;
    }
  } catch {}
}

// ------------------------------------------------------------------ firmware

async function loadManifest() {
  try {
    const res = await fetch("firmware/manifest.json", { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    manifest = await res.json();
    showFwInfo();
  } catch {
    manifest = null;
    setStatus("fwInfo", "Firmware not published yet", "bad");
  }
}

async function deviceVersion() {
  // Returns the installed Sabaidee Switch version, or null if none answers.
  if (!(await enterSetupMode(5000))) return null;
  try {
    const line = await link.command("/info", (l) => l.startsWith("/info "), 2000);
    const i = JSON.parse(line.slice(6));
    return i.version ? `${i.name}|${i.version}` : null;
  } catch {
    return "unknown";
  }
}

async function flashFirmware() {
  if (!manifest) throw new Error("No firmware is published on this site yet.");
  await closeLink();
  const transport = new Transport(port, false);
  let partial = "";
  const terminal = {
    clean() {},
    writeLine(d) { log(partial + d); partial = ""; },
    write(d) { partial += d; },
  };
  const loader = new ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200, terminal });
  const progress = $("flashProgress");
  try {
    try {
      await loader.main();
    } catch (e) {
      throw new Error("Could not start the ESP32 bootloader. Hold the BOOT button, tap EN/RST, release BOOT, then press the button again.");
    }
    const chip = loader.chip.CHIP_NAME;
    const build = manifest.builds.find((b) => (b.variant || "switch") === mode && b.chip.toUpperCase() === chip.toUpperCase());
    if (!build) throw new Error(`This board is ${chip}. This site supports ${manifest.builds.map((b) => b.chip).join(", ")} for now.`);
    stepState("flash", "run", "downloading");
    const res = await fetch("firmware/" + build.file, { cache: "no-store" });
    if (!res.ok) throw new Error("Could not download the firmware.");
    const data = new Uint8Array(await res.arrayBuffer());
    stepState("flash", "run", `writing to ${chip}`);
    progress.value = 0;
    progress.classList.add("show");
    await loader.writeFlash({
      fileArray: [{ data, address: build.offset || 0 }],
      flashMode: "keep",
      flashFreq: "keep",
      flashSize: "keep",
      eraseAll: false,
      compress: true,
      reportProgress: (_i, written, total) => { progress.value = Math.round((written / total) * 100); },
    });
    await loader.after("hard_reset");
  } finally {
    progress.classList.remove("show");
    try { await transport.disconnect(); } catch {}
    try {
      await openLink();
    } catch {
      link = null;
      port = null;
      throw new Error("Lost the USB connection – unplug the ESP32, plug it back in and press the button again.");
    }
  }
}

// ------------------------------------------------------------------ the one-button setup

async function setup() {
  if (mode === "lnpos") return setupLnpos();
  resetSteps();
  setStatus("fwInfo", manifest ? "Firmware " + manifest.version : "");
  const cfg = buildConfig(); // check the form before touching the board
  savePrefs();

  let current = "connect";
  try {
    stepState("connect", "run");
    if (!port) {
      try {
        port = await navigator.serial.requestPort();
      } catch {
        stepState("connect", "", "no port chosen");
        return;
      }
      try {
        await openLink();
      } catch {
        port = null;
        throw new Error("Could not open the USB port. Close Arduino IDE or any serial monitor and try again.");
      }
    }
    stepState("connect", "done");

    current = "flash";
    stepState("flash", "run", "checking what is installed");
    const installed = await deviceVersion();
    const want = `${FW_NAMES[mode]}|${manifest?.version}`;
    if (installed && manifest && installed === want && !$("forceFlash").checked) {
      stepState("flash", "done", `already ${manifest.version}`);
    } else {
      const [iname, iver] = (installed || "").split("|");
      log(!installed || installed === "unknown"
        ? `No ${FW_NAMES[mode]} firmware found – installing.`
        : iname !== FW_NAMES[mode]
          ? `This ESP32 has ${iname} – installing ${FW_NAMES[mode]} ${manifest?.version}.`
          : `Installed ${iver}, updating to ${manifest?.version}.`, "me");
      await flashFirmware();
      stepState("flash", "done", manifest.version);
    }

    current = "save";
    stepState("save", "run");
    await requireSetupMode();
    const json = JSON.stringify(cfg);
    checkReply(await link.command("/config-clear", isReply("/ok clear")));
    for (let i = 0; i < json.length; i += 100) {
      checkReply(await link.command("/config-append " + json.slice(i, i + 100), isReply("/ok append")));
    }
    checkReply(await link.command("/config-save", isReply("/ok saved"), 4000));
    stepState("save", "done");

    current = "online";
    stepState("online", "run", "joining Wi-Fi");
    let wifiWhy = "";
    link.waitFor((l) => l.startsWith("[wifi] \"") && l.includes("not visible"), 40000).then((l) => (wifiWhy = l.replace("[wifi] ", ""))).catch(() => {});
    const wifiFail = link.waitFor((l) => l.startsWith("[wifi] not connected"), 40000)
      .then((l) => { wifiWhy = l.replace("[wifi] not connected: ", "").replace(" (will keep trying)", "") + (wifiWhy ? ". " + wifiWhy : ""); return "wifi"; })
      .catch(() => null);
    const wsOk = link.waitFor((l) => l.startsWith("[ws] connected"), 40000).then(() => "ok").catch(() => null);
    link.waitFor((l) => l.startsWith("[wifi] connected"), 40000).then(() => stepState("online", "run", "Wi-Fi OK, connecting to LNbits")).catch(() => {});
    await link.write("/reboot\n");
    const first = await Promise.race([wsOk, wifiFail]);
    if (first === "wifi") throw new Error(`Could not join Wi-Fi “${cfg.ssid}”: ${wifiWhy || "check the name and password"}. Fix it and press the button again – or join the device’s own Wi-Fi “Sabaidee-…” with your phone to change it there.`);
    if (first !== "ok") throw new Error("The ESP32 joined Wi-Fi but could not reach LNbits. Check the server name and that the ESP32’s Wi-Fi has internet.");
    stepState("online", "done", "listening for payments");
    $("doneBox").classList.add("show");
    log("All done. Waiting for payments – pay the Pay Link QR to test.", "me");
  } catch (e) {
    stepState(current, "fail", e.message);
    e.shown = true;
    throw e;
  }
}

async function another() {
  await closeLink();
  port = null;
  await setup();
}

// ------------------------------------------------------------------ LNPoS / ATM (official LNbits LNPoS firmware)

let walletInfo = null; // {base, key, name} for Online PoS

function lnbitsOrigin(v) {
  let h = v.trim();
  if (!h) return "";
  if (!/^https?:\/\//i.test(h)) h = "https://" + h;
  try {
    const u = new URL(h);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

async function checkWallet() {
  walletInfo = null;
  const base = lnbitsOrigin($("lnserver").value);
  if (!base) throw new Error("Enter your LNbits server, e.g. lnbits.de");
  if (!base.startsWith("https://")) throw new Error("The LNPoS needs an https:// LNbits server.");
  const key = $("inkey").value.trim();
  if (!/^[0-9a-f]{32}$/i.test(key)) throw new Error("Paste the wallet’s Invoice/read key (32 characters).");
  setStatus("addrStatus", "Checking…");
  const wallet = await lnbitsGet(base, "/api/v1/wallet", key);
  if (wallet.id) throw new Error("That is an ADMIN key – it can spend your sats. Use the Invoice/read key instead.");
  walletInfo = { base, key, name: wallet.name };
  const found = await findLnposDevices(base, key);
  setStatus("addrStatus", `OK – wallet “${wallet.name}” on ${new URL(base).host}. ${found}`, "ok");
}

// Read the user's ATM (FOSSA) and Offline PoS (LNPoS) devices with the invoice key and fill
// the strings in, so the ATM / Offline PoS menus appear without copying anything by hand.
// Creating a device needs the admin key, so that stays in LNbits.
async function findLnposDevices(base, key) {
  const kinds = [
    { id: "offlineatm", label: "ATM", ext: "FOSSA", path: "/fossa/api/v1/fossa", lnurl: "/fossa/api/v1/lnurl/" },
    { id: "offlinepos", label: "Offline PoS", ext: "LNPoS", path: "/lnpos/api/v1", lnurl: "/lnpos/api/v2/lnurl/" },
  ];
  const notes = [];
  for (const k of kinds) {
    let list = [];
    try {
      list = await lnbitsGet(base, k.path, key, 8000);
    } catch {
      list = [];
    }
    list = Array.isArray(list) ? list.filter((d) => d && d.id && d.key && d.currency) : [];
    const box = $(k.id);
    if (!list.length) {
      if (!box.value.trim()) notes.push(`${k.label}: none – to add it, create a device in the LNbits ${k.ext} extension, then press Check again.`);
      continue;
    }
    const strings = list.map((d) => `${base}${k.lnurl}${d.id},${d.key},${d.currency}`);
    if (k.id === "offlineatm") {
      // one ATM device per currency -> the LNPoS lets the customer choose (max 4)
      const seen = new Set();
      const pick = list.map((d, i) => [d, strings[i]]).filter(([d]) => !seen.has(d.currency) && seen.add(d.currency)).slice(0, 4);
      box.value = pick.map((x) => x[1]).join("\n");
      notes.push(`ATM: ${pick.map(([d]) => `“${d.title || d.id}” (${d.currency})`).join(", ")} ✓${pick.length > 1 ? " – the ATM will ask which currency" : ""}`);
      continue;
    }
    if (!box.value.trim() || !strings.includes(box.value.trim())) box.value = strings[0];
    const d = list[strings.indexOf(box.value.trim())] || list[0];
    notes.push(`${k.label}: “${d.title || d.id}” (${d.currency})${list.length > 1 ? ` – ${list.length} found, using this one` : ""} ✓`);
  }
  return notes.join(" ");
}

const DECIMALS = { LAK: 0, VND: 0, JPY: 0, sat: 0 };

function checkLnurlString(id, label, ext) {
  const v = $(id).value.trim().replace(/\s+/g, "");
  if (!v) return "";
  const parts = v.split(",");
  if (parts.length < 3 || !/^https:\/\//i.test(parts[0]) || !parts[1]) {
    throw new Error(`Step 2: the ${label} string doesn’t look right. Copy the whole string from the LNbits ${ext} extension (link,secret,currency).`);
  }
  return v;
}

function buildLnposElements() {
  const pin = $("secpin").value.trim();
  if (!/^\d{4,6}$/.test(pin)) throw new Error("Step 2: choose a Security PIN of 4–6 digits. You need it to open Settings and the ATM.");
  const keyTyped = $("inkey").value.trim() || $("lnserver").value.trim();
  if (keyTyped && !walletInfo) throw new Error("Step 1: press “Check” to confirm the LNbits server and key (or clear both fields if you don’t want Online PoS).");
  $("ssid").value = $("ssid").value.trim();
  if (walletInfo && !$("ssid").value) throw new Error("Step 2: Online PoS needs Wi-Fi – enter the Wi-Fi name.");
  const offlinePoS = checkLnurlString("offlinepos", "Offline PoS", "LNPoS");
  const atmLines = $("offlineatm").value.split(/\n+/).map((l) => l.trim().replace(/\s+/g, "")).filter(Boolean);
  if (atmLines.length > 4) throw new Error("Step 2: at most 4 ATM strings (one per currency).");
  const atmCur = new Set();
  for (const l of atmLines) {
    const parts = l.split(",");
    if (parts.length < 3 || !/^https:\/\//i.test(parts[0]) || !parts[1]) {
      throw new Error("Step 2: an ATM string doesn’t look right. Copy the whole string from the LNbits FOSSA extension (link,secret,currency), one per line.");
    }
    if (atmCur.has(parts[2])) throw new Error(`Step 2: two ATM strings use ${parts[2]} – keep one per currency.`);
    atmCur.add(parts[2]);
  }
  const offlineATM = atmLines[0] || "";
  const xpub = $("xpub").value.trim();
  if (!walletInfo && !offlinePoS && !offlineATM && !xpub) {
    throw new Error("Nothing to set up yet: fill in step 1 (Online PoS), an Offline PoS string, an ATM string, or an xPub.");
  }
  const cur = $("lncurrency").value;
  const picked = [...document.querySelectorAll("#curList input:checked")].map((x) => x.value).filter((x) => x !== cur);
  const currencies = [cur, ...picked];
  if (currencies.length > 4) throw new Error(`Step 2: pick at most 4 currencies (you picked ${currencies.length}, including the starting currency ${cur}).`);
  // same names and order as the official LNPoS installer (config.js)
  return [
    { name: "config_offlinepos", value: offlinePoS },
    { name: "config_offlineatm", value: offlineATM },
    { name: "config_masterkey", value: xpub },
    { name: "config_mempool", value: $("mempool").value.trim() || "https://mempool.space" },
    { name: "config_lncurrency", value: cur },
    { name: "config_server", value: walletInfo ? walletInfo.base : "" },
    { name: "config_invoice", value: walletInfo ? walletInfo.key : "" },
    { name: "config_wifi_ssid", value: walletInfo ? $("ssid").value : "" },
    { name: "config_wifi_password", value: walletInfo ? $("password").value : "" },
    { name: "config_securitypin", value: pin },
    { name: "config_fiatdecimalplaces", value: String(DECIMALS[cur] ?? 2) },
    { name: "config_currencies", value: currencies.join(",") },
    { name: "config_atm_list", value: atmLines.join(";") },
  ];
}

function lstep(name, state, note = "") { stepState(name, state, note); }

// LNPoS answers file commands only while its screen shows "USB Config".
async function waitForUsbConfig(maxMs) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      await link.command("/file-read elements.json", (l) => l.trim() === "/file-done", 1500);
      return true;
    } catch {}
  }
  return false;
}

async function setupLnpos() {
  for (const li of document.querySelectorAll("#stepsLnpos li")) stepState(li.dataset.s, "");
  showFwInfo();
  $("doneBox").classList.remove("show");
  $("lnposHint").classList.remove("show");
  const elements = buildLnposElements(); // check the form before touching the device
  savePrefs();
  let current = "lconnect";
  try {
    lstep("lconnect", "run");
    if (!port) {
      try {
        port = await navigator.serial.requestPort();
      } catch {
        lstep("lconnect", "", "no port chosen");
        return;
      }
      try {
        await openLink();
      } catch {
        port = null;
        throw new Error("Could not open the USB port. Close Arduino IDE or any serial monitor and try again.");
      }
    }
    lstep("lconnect", "done");

    current = "lflash";
    if ($("lnposFlash").checked) {
      const b = manifest?.builds.find((x) => x.variant === "lnpos");
      if (!b) throw new Error("The LNPoS firmware is not published on this site yet.");
      lstep("lflash", "run", "installing " + (b.version || "LNPoS"));
      await flashFirmware();
      lstep("lflash", "done", b.version || "LNPoS");
    } else {
      lstep("lflash", "done", "skipped");
    }

    current = "lusb";
    lstep("lusb", "run", "waiting for you on the LNPoS keypad");
    $("lnposHint").classList.add("show");
    log("Waiting for the LNPoS: Settings → PIN → hold 1 for USB Config.", "me");
    if (!(await waitForUsbConfig(5 * 60 * 1000))) {
      throw new Error("The LNPoS did not open USB Config within 5 minutes. On the keypad: Settings → PIN → hold 1, then press the button again.");
    }
    $("lnposHint").classList.remove("show");
    lstep("lusb", "done");

    current = "lsave";
    lstep("lsave", "run");
    const isAck = (l) => l.startsWith("removeFile") || l.startsWith("appendToFile");
    await link.command("/file-remove elements.json", isAck, 3000);
    // one JSON element per line: LNPoS adds a newline after each append
    const lines = ["[", ...elements.map((e, i) => JSON.stringify(e) + (i < elements.length - 1 ? "," : "")), "]"];
    for (const line of lines) await link.command("/file-append elements.json " + line, isAck, 3000);
    // read it back and compare
    const got = [];
    const collect = (l) => { if (l.startsWith("/file-read ")) got.push(l.slice(11)); return l.trim() === "/file-done"; };
    await link.command("/file-read elements.json", collect, 4000);
    let back = null;
    try { back = JSON.parse(got.join("\n")); } catch {}
    if (!back || JSON.stringify(back) !== JSON.stringify(elements)) {
      throw new Error("The settings did not save correctly on the LNPoS. Press the button again (untick “Install the LNPoS firmware first”).");
    }
    await link.command("/config-done", (l) => l.trim() === "/config-done", 3000).catch(() => {});
    await link.reset(); // restart with the new settings
    lstep("lsave", "done", "LNPoS restarting");
    $("doneBox").classList.add("show");
    const modes = [walletInfo && "Online PoS", elements[0].value && "Offline PoS", elements[1].value && "ATM", elements[2].value && "OnChain"].filter(Boolean);
    log("LNPoS set up with: " + modes.join(", ") + ".", "me");
  } catch (e) {
    $("lnposHint").classList.remove("show");
    stepState(current, "fail", e.message);
    e.shown = true;
    throw e;
  }
}

// ------------------------------------------------------------------ tools

async function testOutput() {
  if (!link) throw new Error("Press “Connect & set up ESP32” first.");
  if (mode === "soundbox") {
    setStatus("toolStatus", "Playing “ໄດ້ຮັບ ສອງພັນຫ້າຮ້ອຍ ແຊັດ”…");
    await requireSetupMode();
    const reply = await link.command(`/say 2500 ${$("volume").value}`, (l) => l === "/ok say" || l.startsWith("/error"), 15000);
    if (reply.startsWith("/error")) throw new Error("This ESP32 has the Switch firmware – run “Connect & set up ESP32” in Soundbox mode first.");
    await link.write("/reboot\n");
    setStatus("toolStatus", "Done – did you hear it?", "ok");
    return;
  }
  const pin = Number($("pin").value);
  const ms = Math.min(10000, Math.max(200, Math.round(Number($("onSec").value) * 1000) || 2000));
  setStatus("toolStatus", `GPIO ${pin} on for ${(ms / 1000).toFixed(1)} s…`);
  await requireSetupMode();
  checkReply(await link.command(`/test ${pin} ${ms} ${$("activeLow").checked ? 1 : 0}`, isReply("/ok test"), ms + 3000));
  await link.write("/reboot\n");
  setStatus("toolStatus", "Done – did it switch on?", "ok");
}

async function readSettings() {
  if (!link) throw new Error("Press “Connect & set up ESP32” first.");
  await requireSetupMode();
  const line = await link.command("/config-read", (l) => l.startsWith("/config "), 3000);
  const c = JSON.parse(line.slice(8) || "{}");
  await link.write("/reboot\n");
  if (!c.ssid) {
    setStatus("toolStatus", "No settings on this ESP32 yet.");
    return;
  }
  $("ssid").value = c.ssid;
  $("pin").value = c.pin;
  $("pin").dispatchEvent(new Event("change"));
  $("onSec").value = (c.onMs || 5000) / 1000;
  $("perUnit").checked = !!c.perUnit;
  if (c.volume) { $("volume").value = c.volume; $("volume").dispatchEvent(new Event("input")); }
  if (c.address) $("lnaddr").value = c.address;
  if (c.inkey) $("inkey").value = c.inkey;
  if (c.channel) log("This ESP32 uses the old webhook method, which LNbits v1.7+ blocks. Press “Connect & set up ESP32” to switch it to the key method.", "err");
  if (c.address && c.inkey) await checkAddress().catch((e) => setStatus("addrStatus", e.message, "bad"));
  setStatus("toolStatus", `Wi-Fi “${c.ssid}”, ${c.address || c.host}, GPIO ${c.pin}`, "ok");
}

async function disconnect() {
  await closeLink();
  port = null;
  setStatus("toolStatus", "Disconnected");
}

// ------------------------------------------------------------------ init

function updateButtons() {
  const noSerial = !("serial" in navigator);
  $("btnSetup").disabled = busy || noSerial;
  $("btnAnother").disabled = busy;
  for (const id of ["btnTest", "btnRead", "btnDisconnect"]) $(id).disabled = busy || !link;
  $("btnAddr").disabled = busy;
}

async function task(fn, statusId) {
  if (busy) return;
  busy = true;
  updateButtons();
  try {
    await fn();
  } catch (e) {
    const msg = e?.message || String(e);
    log("Error: " + msg, "err");
    $("toolsBox").open = true;
    if (statusId && !e?.shown) setStatus(statusId, msg, "bad");
  } finally {
    busy = false;
    updateButtons();
  }
}

function init() {
  const sel = $("pin");
  for (const [n, note] of PINS) {
    const o = document.createElement("option");
    o.value = n;
    o.textContent = `GPIO ${n}` + (note ? ` – ${note}` : "");
    sel.appendChild(o);
  }
  loadPrefs();
  let start = location.hash.replace("#", "");
  if (!["switch", "soundbox", "lnpos"].includes(start)) { try { start = localStorage.getItem(MODE_KEY) || "switch"; } catch { start = "switch"; } }
  setMode(start);
  for (const b of document.querySelectorAll(".modes .mode")) b.onclick = () => setMode(b.dataset.mode);
  window.addEventListener("hashchange", () => setMode(location.hash.replace("#", "")));
  const showVol = () => ($("volumeVal").textContent = $("volume").value + "%");
  $("volume").addEventListener("input", showVol);
  showVol();
  if (!$("pin").value) $("pin").value = "13"; // a saved pin that is no longer offered

  if (!("serial" in navigator)) $("browserNotice").classList.add("show");
  else {
    navigator.serial.addEventListener("disconnect", (e) => {
      if (e.target === port) {
        link = null;
        port = null;
        log("ESP32 unplugged.", "me");
        updateButtons();
      }
    });
  }

  const showPin = () => {
    for (const t of document.querySelectorAll(".gpio-label")) t.textContent = "GPIO " + $("pin").value;
  };
  $("pin").addEventListener("change", showPin);
  showPin();
  $("btnAddr").onclick = () => task(mode === "lnpos" ? checkWallet : checkAddress, "addrStatus");
  for (const id of ["lnaddr", "inkey"]) {
    $(id).onkeydown = (e) => { if (e.key === "Enter") task(checkAddress, "addrStatus"); };
    $(id).oninput = () => {
      if (addrInfo) { addrInfo = null; $("linkCard").classList.remove("show"); setStatus("addrStatus", "Press “Check” again"); }
      // check by itself once both fields look complete (e.g. right after pasting the key)
      if (mode === "lnpos") { walletInfo = null; return; }
      if (/^[0-9a-f]{32}$/i.test($("inkey").value.trim()) && /@.+\./.test($("lnaddr").value)) task(checkAddress, "addrStatus");
    };
  }
  $("btnPrint").onclick = downloadPrintable;
  $("btnSetup").onclick = () => task(setup, "fwInfo");
  $("btnAnother").onclick = () => task(another, "fwInfo");
  $("btnTest").onclick = () => task(testOutput, "toolStatus");
  $("btnRead").onclick = () => task(readSettings, "toolStatus");
  $("btnDisconnect").onclick = () => task(disconnect, "toolStatus");
  $("btnCopyLog").onclick = async () => {
    const text = [...logEl.childNodes].map((n) => n.textContent).join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = document.createElement("textarea");
      t.value = text;
      document.body.appendChild(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    $("btnCopyLog").textContent = "Copied ✓";
    setTimeout(() => ($("btnCopyLog").textContent = "Copy log"), 1500);
  };

  updateButtons();
  loadManifest();
  log("Ready.", "me");
}

init();

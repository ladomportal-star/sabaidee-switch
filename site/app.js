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
const REMEMBER = ["lnaddr", "ssid", "pin", "onSec", "maxSec", "activeLow"];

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
  const li = document.querySelector(`#steps li[data-s="${name}"]`);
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

// ------------------------------------------------------------------ Lightning Address + webhook

let addrInfo = null; // resolved Lightning Address
const HOOKS_KEY = PREFS_KEY + ".hooks"; // address -> webhook URL (so re-setup reuses it)

function cleanHost(h) {
  return h.trim().replace(/^(https?|wss?):\/\//i, "").replace(/\/.*$/, "");
}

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

function loadHooks() {
  try { return JSON.parse(localStorage.getItem(HOOKS_KEY) || "{}"); } catch { return {}; }
}
function saveHook(addr, url) {
  try {
    const h = loadHooks();
    h[addr] = url;
    localStorage.setItem(HOOKS_KEY, JSON.stringify(h));
  } catch {}
}
function randomChannel() {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return "ss-" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function parseWebhook(url) {
  try {
    const u = new URL(url.trim());
    const m = u.pathname.match(/^(.*)\/api\/v1\/ws\/([A-Za-z0-9_-]{12,})$/);
    if (!m) return null;
    return {
      base: u.origin + m[1],
      host: u.hostname,
      port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
      ssl: u.protocol === "https:",
      channel: m[2],
    };
  } catch {
    return null;
  }
}

async function checkAddress() {
  addrInfo = null;
  $("linkCard").classList.remove("show");
  $("hookBox").hidden = true;
  const addr = $("lnaddr").value.trim().toLowerCase();
  const m = addr.match(/^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?)$/);
  if (!m) throw new Error("That doesn’t look like a Lightning Address (name@domain).");
  const [, user, domain] = m;
  const wellKnown = `https://${domain}/.well-known/lnurlp/${user}`;
  setStatus("addrStatus", "Checking…");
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
  if (!cbm) {
    throw new Error("This address isn’t an LNbits Pay Link. Create the Lightning Address in your LNbits Pay Links extension.");
  }
  const base = cb.origin + cbm[1];
  let meta = [];
  try { meta = JSON.parse(j.metadata); } catch {}
  const text = (meta.find((x) => x[0] === "text/plain") || [])[1] || addr;
  addrInfo = {
    addr, base, linkId: cbm[2], text,
    min: Math.ceil(j.minSendable / 1000), max: Math.floor(j.maxSendable / 1000),
    lnurl: bech32("lnurl", new TextEncoder().encode(wellKnown)).toUpperCase(),
  };

  const saved = loadHooks()[addr];
  const hook = saved && parseWebhook(saved) ? saved : `${base}/api/v1/ws/${randomChannel()}?data=paid`;
  $("webhook").value = hook;
  saveHook(addr, hook);

  $("linkQr").src = makeQr("lightning:" + addrInfo.lnurl).createDataURL(5, 0);
  $("linkTitle").textContent = addr;
  $("linkInfo").textContent = `${amountText()} · LNbits at ${new URL(base).host} · print this QR and stick it on your device`;
  $("linkCard").classList.add("show");
  $("lnurlpLink").href = base + "/lnurlp/";
  $("hookLinkName").textContent = `the link with username “${user}”`;
  $("hookBox").hidden = false;
  setStatus("addrStatus", saved ? "OK – using your saved webhook" : "OK – now do the one-time step below", "ok");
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

async function sendSignal() {
  const hook = parseWebhook($("webhook").value);
  if (!hook) throw new Error("No webhook URL yet – check your Lightning Address in step 1.");
  setStatus("signalStatus", "Sending…");
  const res = await fetch(`${hook.base}/api/v1/ws/${hook.channel}?data=paid`, { method: "POST" });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.sent === false) throw new Error("LNbits did not accept the test signal.");
  setStatus("signalStatus", "Sent – the device should switch on now.", "ok");
}

// ------------------------------------------------------------------ settings

function buildConfig() {
  const num = (id) => Number($(id).value);
  if (!addrInfo) throw new Error("Step 1: enter your Lightning Address and press “Check address”.");
  const hook = parseWebhook($("webhook").value);
  if (!hook) throw new Error("Step 1: the webhook URL is not valid – press “Check address” again.");
  if (!$("ssid").value) throw new Error("Step 2: enter the Wi-Fi name.");
  const onMs = Math.round(num("onSec") * 1000);
  if (!(onMs > 0)) throw new Error("Step 2: “Switch on for” must be more than 0 seconds.");
  saveHook(addrInfo.addr, $("webhook").value.trim());
  return {
    ssid: $("ssid").value,
    password: $("password").value,
    host: hook.host,
    port: hook.port,
    ssl: hook.ssl,
    inkey: "",
    channel: hook.channel,
    pin: num("pin"),
    activeLow: $("activeLow").checked,
    minSats: 1,
    onMs,
    perUnit: false,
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
    setStatus("fwInfo", "Firmware " + manifest.version);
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
    return JSON.parse(line.slice(6)).version || null;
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
    const build = manifest.builds.find((b) => b.chip.toUpperCase() === chip.toUpperCase());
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
    if (installed && manifest && installed === manifest.version && !$("forceFlash").checked) {
      stepState("flash", "done", `already ${installed}`);
    } else {
      log(installed ? `Installed ${installed}, updating to ${manifest?.version}.` : "No Sabaidee Switch firmware found – installing.", "me");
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
    if (first === "wifi") throw new Error(`Could not join Wi-Fi “${cfg.ssid}”: ${wifiWhy || "check the name and password"}. Fix it and press the button again.`);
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

// ------------------------------------------------------------------ tools

async function testOutput() {
  if (!link) throw new Error("Press “Connect & set up ESP32” first.");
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
  if (c.address) $("lnaddr").value = c.address;
  if (c.channel) {
    const hook = `${c.ssl === false ? "http" : "https"}://${c.host}${c.port && c.port !== 443 && c.port !== 80 ? ":" + c.port : ""}/api/v1/ws/${c.channel}?data=paid`;
    if (c.address) saveHook(c.address, hook);
    $("webhook").value = hook;
  }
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
  $("btnSignal").disabled = busy;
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
  $("btnAddr").onclick = () => task(checkAddress, "addrStatus");
  $("lnaddr").onkeydown = (e) => { if (e.key === "Enter") task(checkAddress, "addrStatus"); };
  $("webhook").onchange = () => {
    if (!addrInfo) return;
    if (parseWebhook($("webhook").value)) {
      saveHook(addrInfo.addr, $("webhook").value.trim());
      setStatus("addrStatus", "Webhook URL updated", "ok");
    } else setStatus("addrStatus", "That webhook URL doesn’t look right", "bad");
  };
  $("btnCopy").onclick = async () => {
    try { await navigator.clipboard.writeText($("webhook").value); } catch { $("webhook").select(); document.execCommand("copy"); }
    $("btnCopy").textContent = "Copied ✓";
    setTimeout(() => ($("btnCopy").textContent = "Copy"), 1500);
  };
  $("btnSignal").onclick = () => task(sendSignal, "signalStatus");
  $("btnPrint").onclick = downloadPrintable;
  $("btnSetup").onclick = () => task(setup, "fwInfo");
  $("btnAnother").onclick = () => task(another, "fwInfo");
  $("btnTest").onclick = () => task(testOutput, "toolStatus");
  $("btnRead").onclick = () => task(readSettings, "toolStatus");
  $("btnDisconnect").onclick = () => task(disconnect, "toolStatus");

  updateButtons();
  loadManifest();
  if ($("lnaddr").value) task(checkAddress, "addrStatus");
  log("Ready.", "me");
}

init();

import { ESPLoader, Transport } from "./vendor/esptool.js";
import qrcode from "./vendor/qrcode.mjs";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Output pins that are safe on a classic ESP32 (first ones are best).
const PINS = [
  [13, "recommended"], [25, ""], [26, ""], [27, ""], [32, ""], [33, ""],
  [4, ""], [5, ""], [14, ""], [16, ""], [17, ""], [18, ""], [19, ""], [21, ""],
  [22, ""], [23, ""], [2, "on-board LED"], [12, "may block boot"], [15, "may block boot"],
];
const PREFS_KEY = "sabaideeSwitch.prefs.v1";
const NON_SECRET = ["ssid", "host", "port", "ssl", "pin", "activeLow", "minSats", "onSec", "mode", "maxSec", "memo"];

let port = null;
let link = null;
let manifest = null;
let busy = false;
let invoicePoll = null;
let batchDone = 0;

// ------------------------------------------------------------------ log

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

// ------------------------------------------------------------------ serial link (normal 115200 text mode)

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
  if (line.startsWith("/error")) throw new Error(line.replace("/error ", "Device says: "));
  return line;
}

// Put the device in settings mode (reboots it if it is running normally).
async function ensureConfigMode() {
  try {
    await link.command("/ping", (l) => l === "/pong", 700);
    return;
  } catch {}
  log("Restarting the ESP32 into settings mode…", "me");
  await link.reset();
  const start = Date.now();
  while (Date.now() - start < 9000) {
    try {
      await link.command("/ping", (l) => l === "/pong", 350);
      await sleep(300); // let extra /pong replies drain
      return;
    } catch {}
  }
  throw new Error("The ESP32 didn't answer. Install the firmware in step 2 first, or press the EN/RST button on the board while this is waiting.");
}

// ------------------------------------------------------------------ UI state

function updateButtons() {
  const connected = !!port;
  $("btnConnect").disabled = busy || connected || !("serial" in navigator);
  $("btnDisconnect").disabled = busy || !connected;
  $("btnFlash").disabled = busy || !connected || (!manifest && !$("customBin").files.length);
  for (const id of ["btnSave", "btnRead", "btnTest", "btnRun"]) $(id).disabled = busy || !connected;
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
    if (statusId) setStatus(statusId, msg, "bad");
  } finally {
    busy = false;
    updateButtons();
  }
}

// ------------------------------------------------------------------ step 1: connect

async function connect() {
  try {
    port = await navigator.serial.requestPort();
  } catch {
    return; // user closed the picker
  }
  try {
    await openLink();
  } catch (e) {
    port = null;
    setStatus("connStatus", "Could not open the port – is another program (Arduino IDE, serial monitor) using it?", "bad");
    return;
  }
  const info = port.getInfo();
  setStatus("connStatus", "Connected" + (info.usbVendorId ? ` (USB ${info.usbVendorId.toString(16)}:${(info.usbProductId || 0).toString(16)})` : ""), "ok");
  log("Port opened.", "me");
  try {
    const reply = await link.command("/ping", (l) => l === "/pong" || l === "/pong-run", 1200);
    log(reply === "/pong" ? "Sabaidee Switch firmware found (settings mode)." : "Sabaidee Switch firmware found (running).", "me");
  } catch {
    log("No answer yet – if the firmware is not installed, continue with step 2.", "me");
  }
}

async function disconnect() {
  await closeLink();
  port = null;
  setStatus("connStatus", "Not connected");
  log("Disconnected.", "me");
}

// ------------------------------------------------------------------ step 2: flash

async function loadManifest() {
  try {
    const res = await fetch("firmware/manifest.json", { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    manifest = await res.json();
    $("fwVersion").textContent = manifest.version || "";
  } catch {
    manifest = null;
    $("fwVersion").textContent = "(no build published yet)";
  }
  updateButtons();
}

async function getImage(chipName) {
  const custom = $("customBin").files[0];
  if (custom) {
    log(`Using your file ${custom.name} (${custom.size} bytes) at 0x0`, "me");
    return { data: new Uint8Array(await custom.arrayBuffer()), offset: 0 };
  }
  const build = manifest.builds.find((b) => b.chip.toUpperCase() === chipName.toUpperCase());
  if (!build) {
    const known = manifest.builds.map((b) => b.chip).join(", ");
    throw new Error(`This board is ${chipName}, but the published firmware is for ${known}.`);
  }
  const res = await fetch("firmware/" + build.file, { cache: "no-store" });
  if (!res.ok) throw new Error("Could not download firmware file " + build.file);
  return { data: new Uint8Array(await res.arrayBuffer()), offset: build.offset || 0 };
}

async function flash() {
  const batch = $("batchMode").checked;
  if (batch) formToConfig(); // stop early if the settings are incomplete
  const progress = $("flashProgress");
  setStatus("flashStatus", "Connecting to the bootloader…");
  await closeLink();
  const transport = new Transport(port, false);
  let partial = "";
  const terminal = {
    clean() {},
    writeLine(d) { log(partial + d); partial = ""; },
    write(d) { partial += d; },
  };
  const loader = new ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200, terminal });
  try {
    try {
      await loader.main();
    } catch (e) {
      throw new Error("Could not enter download mode. Hold the BOOT button, press EN/RST, release BOOT, then try again. (" + e.message + ")");
    }
    const chipName = loader.chip.CHIP_NAME;
    const { data, offset } = await getImage(chipName);
    setStatus("flashStatus", `Writing ${(data.length / 1024).toFixed(0)} KB to ${chipName}…`);
    progress.classList.add("show");
    progress.value = 0;
    await loader.writeFlash({
      fileArray: [{ data, address: offset }],
      flashMode: "keep",
      flashFreq: "keep",
      flashSize: "keep",
      eraseAll: $("eraseAll").checked,
      compress: true,
      reportProgress: (_i, written, total) => { progress.value = Math.round((written / total) * 100); },
    });
    progress.value = 100;
    await loader.after("hard_reset");
    setStatus("flashStatus", "Installed. Now fill in the settings below.", "ok");
    log("Firmware installed.", "me");
  } catch (e) {
    setStatus("flashStatus", "Install failed – see the log.", "bad");
    throw e;
  } finally {
    try { await transport.disconnect(); } catch {}
    try {
      await openLink();
    } catch (e) {
      log("Could not reopen the port – unplug and reconnect the board, then press Connect.", "err");
      link = null;
      port = null;
      setStatus("connStatus", "Reconnect needed", "bad");
    }
  }
  if (batch && link) {
    await saveConfig();
    await startDevice();
    batchDone++;
    setStatus("batchCount", `${batchDone} board${batchDone > 1 ? "s" : ""} done this session`, "ok");
    log(`Board ${batchDone} ready. Unplug it, plug in the next one, press Disconnect → Connect → Install.`, "me");
  }
}

// ------------------------------------------------------------------ step 3: settings

function cleanHost(h) {
  return h.trim().replace(/^(https?|wss?):\/\//i, "").replace(/\/.*$/, "");
}

function formToConfig() {
  const num = (id) => Number($(id).value);
  const cfg = {
    ssid: $("ssid").value,
    password: $("password").value,
    host: cleanHost($("host").value),
    port: num("port") || 443,
    ssl: $("ssl").checked,
    inkey: $("inkey").value.trim(),
    pin: num("pin"),
    activeLow: $("activeLow").checked,
    minSats: Math.max(1, Math.round(num("minSats"))),
    onMs: Math.round(num("onSec") * 1000),
    perUnit: $("mode").value === "per",
    maxMs: Math.round(num("maxSec") * 1000),
    memo: $("memo").value.trim(),
  };
  if (!cfg.ssid) throw new Error("Enter your Wi-Fi name.");
  if (!cfg.host) throw new Error("Enter your LNbits server.");
  if (!/^[0-9a-f]{16,}$/i.test(cfg.inkey)) throw new Error("The invoice key should be a long hex string from LNbits.");
  if (!(cfg.onMs > 0)) throw new Error("“Switch on for” must be more than 0 seconds.");
  if (cfg.maxMs < cfg.onMs) cfg.maxMs = cfg.onMs;
  return cfg;
}

function configToForm(c) {
  const set = (id, v) => { if (v !== undefined && v !== null) $(id).value = v; };
  set("ssid", c.ssid); set("password", c.password); set("host", c.host);
  set("port", c.port); set("inkey", c.inkey); set("pin", c.pin);
  set("minSats", c.minSats); set("memo", c.memo);
  if (c.ssl !== undefined) $("ssl").checked = !!c.ssl;
  if (c.activeLow !== undefined) $("activeLow").checked = !!c.activeLow;
  if (c.onMs) $("onSec").value = c.onMs / 1000;
  if (c.maxMs) $("maxSec").value = c.maxMs / 1000;
  if (c.perUnit !== undefined) $("mode").value = c.perUnit ? "per" : "fixed";
}

function savePrefs() {
  try {
    const p = {};
    for (const id of NON_SECRET) {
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

async function saveConfig() {
  const cfg = formToConfig();
  savePrefs();
  setStatus("cfgStatus", "Saving…");
  await ensureConfigMode();
  const json = JSON.stringify(cfg);
  checkReply(await link.command("/config-clear", isReply("/ok clear")));
  for (let i = 0; i < json.length; i += 100) {
    checkReply(await link.command("/config-append " + json.slice(i, i + 100), isReply("/ok append")));
  }
  checkReply(await link.command("/config-save", isReply("/ok saved"), 4000));
  setStatus("cfgStatus", "Saved on the device ✓", "ok");
  log("Settings saved. Press “Start device” in step 4.", "me");
}

async function readConfig() {
  setStatus("cfgStatus", "Reading…");
  await ensureConfigMode();
  const line = await link.command("/config-read", (l) => l.startsWith("/config "), 3000);
  const cfg = JSON.parse(line.slice(8) || "{}");
  if (!cfg.ssid) {
    setStatus("cfgStatus", "No settings saved on this device yet.");
    return;
  }
  configToForm(cfg);
  setStatus("cfgStatus", "Loaded from the device ✓", "ok");
}

async function testOutput() {
  const pin = Number($("pin").value);
  const ms = Math.min(10000, Math.max(200, Math.round(Number($("onSec").value) * 1000) || 2000));
  setStatus("cfgStatus", `Switching GPIO ${pin} on for ${(ms / 1000).toFixed(1)} s…`);
  await ensureConfigMode();
  checkReply(await link.command(`/test ${pin} ${ms} ${$("activeLow").checked ? 1 : 0}`, isReply("/ok test"), ms + 3000));
  setStatus("cfgStatus", "Test done – did your device switch on?", "ok");
}

async function checkKey() {
  const base = lnbitsBase();
  const inkey = $("inkey").value.trim();
  if (!inkey) throw new Error("Fill in the invoice key first.");
  setStatus("keyStatus", "Checking…");
  let res;
  try {
    res = await fetch(base + "/api/v1/wallet", { headers: { "X-Api-Key": inkey } });
  } catch {
    throw new Error("Could not reach " + base + " – check the server name (and that it allows browser requests).");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("LNbits rejected the key (" + (body.detail || res.status) + ").");
  if (body.id) {
    setStatus("keyStatus", "This is an ADMIN key – it can spend your sats. Use the Invoice/read key instead.", "bad");
    return;
  }
  const sats = Math.floor((body.balance || 0) / 1000);
  setStatus("keyStatus", `OK – wallet “${body.name}”, ${sats.toLocaleString()} sats`, "ok");
}

function exportSettings() {
  const c = {};
  for (const id of ["ssid", "password", "host", "port", "inkey", "pin", "minSats", "memo"]) c[id] = $(id).value;
  c.ssl = $("ssl").checked;
  c.activeLow = $("activeLow").checked;
  c.onMs = Math.round(Number($("onSec").value) * 1000);
  c.maxMs = Math.round(Number($("maxSec").value) * 1000);
  c.perUnit = $("mode").value === "per";
  const blob = new Blob([JSON.stringify({ sabaideeSwitch: 1, ...c }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "sabaidee-switch-settings.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importSettings(file) {
  const c = JSON.parse(await file.text());
  if (!c || typeof c !== "object") throw new Error("Not a settings file.");
  configToForm(c);
  setStatus("cfgStatus", "Settings loaded from file – press “Save to device”.", "ok");
}

// ------------------------------------------------------------------ step 4: run + test invoice

async function startDevice() {
  await link.write("/reboot\n");
  setStatus("runStatus", "Restarting… watch the log below.", "ok");
}

function lnbitsBase() {
  const host = cleanHost($("host").value);
  if (!host) throw new Error("Fill in the LNbits server in step 3 first.");
  const p = Number($("port").value) || 443;
  const ssl = $("ssl").checked;
  const showPort = (ssl && p !== 443) || (!ssl && p !== 80);
  return `${ssl ? "https" : "http"}://${host}${showPort ? ":" + p : ""}`;
}

async function createInvoice() {
  const base = lnbitsBase();
  const inkey = $("inkey").value.trim();
  if (!inkey) throw new Error("Fill in the invoice key in step 3 first.");
  const amount = Math.max(1, Math.round(Number($("minSats").value) || 21));
  const memo = $("memo").value.trim() || "Sabaidee Switch test";
  setStatus("runStatus", "Creating invoice…");
  let res;
  try {
    res = await fetch(base + "/api/v1/payments", {
      method: "POST",
      headers: { "X-Api-Key": inkey, "Content-Type": "application/json" },
      body: JSON.stringify({ out: false, amount, memo, unit: "sat" }),
    });
  } catch {
    throw new Error("Could not reach " + base + " – check the server name.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("LNbits: " + (body.detail || res.status));
  const bolt11 = body.bolt11 || body.payment_request;
  const hash = body.payment_hash;

  const qr = qrcode(0, "L");
  qr.addData(("lightning:" + bolt11).toUpperCase(), "Alphanumeric");
  qr.make();
  $("qrImg").src = qr.createDataURL(6, 0);
  $("qrText").textContent = bolt11;
  $("qrState").textContent = `Pay ${amount} sats with any Lightning wallet`;
  $("qrBox").classList.add("show");
  setStatus("runStatus", "");
  log(`Test invoice for ${amount} sats created.`, "me");

  clearInterval(invoicePoll);
  const started = Date.now();
  invoicePoll = setInterval(async () => {
    if (Date.now() - started > 10 * 60 * 1000) return clearInterval(invoicePoll);
    try {
      const r = await fetch(`${base}/api/v1/payments/${hash}`, { headers: { "X-Api-Key": inkey } });
      const s = await r.json();
      if (s.paid) {
        clearInterval(invoicePoll);
        $("qrState").textContent = "Paid ✓ – the ESP32 should switch on now";
        log("LNbits says the test invoice is paid.", "pay");
      }
    } catch {}
  }, 2000);
}

// ------------------------------------------------------------------ init

function init() {
  const sel = $("pin");
  for (const [n, note] of PINS) {
    const o = document.createElement("option");
    o.value = n;
    o.textContent = `GPIO ${n}` + (note ? ` – ${note}` : "");
    sel.appendChild(o);
  }
  loadPrefs();

  if (!("serial" in navigator)) $("browserNotice").classList.add("show");
  else {
    navigator.serial.addEventListener("disconnect", (e) => {
      if (e.target === port || e.port === port) {
        link = null;
        port = null;
        setStatus("connStatus", "Board unplugged", "bad");
        updateButtons();
      }
    });
  }

  $("btnConnect").onclick = () => task(connect);
  $("btnDisconnect").onclick = () => task(disconnect);
  $("btnFlash").onclick = () => task(flash);
  $("customBin").onchange = updateButtons;
  $("cfgForm").onsubmit = (e) => { e.preventDefault(); task(saveConfig, "cfgStatus"); };
  $("btnRead").onclick = () => task(readConfig, "cfgStatus");
  $("btnTest").onclick = () => task(testOutput, "cfgStatus");
  $("btnRun").onclick = () => task(startDevice, "runStatus");
  $("btnInvoice").onclick = () => task(createInvoice, "runStatus");
  $("btnCheckKey").onclick = () => task(checkKey, "keyStatus");
  $("btnExport").onclick = exportSettings;
  $("btnImport").onclick = () => $("importFile").click();
  $("importFile").onchange = (e) => {
    const f = e.target.files[0];
    if (f) task(() => importSettings(f), "cfgStatus");
    e.target.value = "";
  };

  updateButtons();
  loadManifest();
  log("Ready. Connect your ESP32 to begin.", "me");
}

init();

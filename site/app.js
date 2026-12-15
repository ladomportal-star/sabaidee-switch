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
const PREFS_KEY = "sabaideeSwitch.prefs.v2";
const REMEMBER = ["host", "ssid", "pin", "onSec", "maxSec", "port", "ssl", "activeLow", "perUnit"];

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

// ------------------------------------------------------------------ LNbits + Pay Links

function cleanHost(h) {
  return h.trim().replace(/^(https?|wss?):\/\//i, "").replace(/\/.*$/, "");
}
function lnbitsBase() {
  const host = cleanHost($("host").value);
  if (!host) throw new Error("Enter your LNbits server first.");
  const p = Number($("port").value) || 443;
  const ssl = $("ssl").checked;
  const showPort = (ssl && p !== 443) || (!ssl && p !== 80);
  return `${ssl ? "https" : "http"}://${host}${showPort ? ":" + p : ""}`;
}
async function lnbitsGet(path) {
  const base = lnbitsBase();
  const key = $("inkey").value.trim();
  if (!key) throw new Error("Paste your invoice/read key first.");
  let res;
  try {
    res = await fetch(base + path, { headers: { "X-Api-Key": key } });
  } catch {
    throw new Error("Could not reach " + base + " – check the server name.");
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 404) throw new Error("not-found");
  if (!res.ok) throw new Error("LNbits: " + (body.detail || "error " + res.status));
  return body;
}

async function loadPayLinks() {
  setStatus("linkStatus", "Checking…");
  const wallet = await lnbitsGet("/api/v1/wallet");
  if (wallet.id) {
    throw new Error("That is an ADMIN key – it can spend your sats. Please use the Invoice/read key.");
  }
  try {
    payLinks = await lnbitsGet("/lnurlp/api/v1/links");
  } catch (e) {
    if (e.message === "not-found") throw new Error("The Pay Links extension is not enabled on this LNbits. Enable it under Extensions.");
    throw e;
  }
  $("lnurlpLink").href = lnbitsBase() + "/lnurlp/";
  const sel = $("paylink");
  sel.innerHTML = "";
  for (const l of payLinks) {
    const o = document.createElement("option");
    o.value = l.id;
    o.textContent = `${l.description} – ${amountText(l)}`;
    sel.appendChild(o);
  }
  const any = document.createElement("option");
  any.value = "";
  any.textContent = "Any payment into this wallet";
  sel.appendChild(any);
  $("linkPick").hidden = false;
  const saved = localStorage.getItem(PREFS_KEY + ".link");
  if (saved && payLinks.some((l) => l.id === saved)) sel.value = saved;
  showLink();
  const n = payLinks.length;
  setStatus("linkStatus", `Wallet “${wallet.name}” · ${n} Pay Link${n === 1 ? "" : "s"}`, n ? "ok" : "bad");
}

function amountText(l) {
  const unit = l.currency || "sats";
  return l.min === l.max ? `${l.min} ${unit}` : `${l.min}–${l.max} ${unit}`;
}
function selectedLink() {
  return payLinks.find((l) => l.id === $("paylink").value) || null;
}
function linkQrText(l) {
  return l.lnurl ? "lightning:" + l.lnurl : "";
}
function makeQr(text) {
  const qr = qrcode(0, "M");
  qr.addData(text.toUpperCase(), "Alphanumeric");
  qr.make();
  return qr;
}
function showLink() {
  const l = selectedLink();
  try { localStorage.setItem(PREFS_KEY + ".link", $("paylink").value); } catch {}
  if (!l || !l.lnurl) {
    $("linkCard").classList.remove("show");
    return;
  }
  $("linkQr").src = makeQr(linkQrText(l)).createDataURL(5, 0);
  $("linkTitle").textContent = l.description;
  const host = cleanHost($("host").value);
  $("linkInfo").textContent = amountText(l) + (l.username ? ` · ${l.username}@${l.domain || host}` : "") +
    " · this QR never changes – print it and stick it on your device";
  $("linkCard").classList.add("show");
}

function downloadPrintable() {
  const l = selectedLink();
  if (!l) return;
  const qr = makeQr(linkQrText(l));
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
  g.font = "700 48px system-ui, 'Noto Sans Lao', sans-serif";
  g.fillText(l.description.slice(0, 28), W / 2, 100);
  const x0 = (W - q) / 2, y0 = 150;
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) g.fillRect(x0 + k * cell, y0 + r * cell, cell, cell);
  g.font = "600 34px system-ui, sans-serif";
  g.fillText("Scan & pay with Bitcoin ⚡ Lightning", W / 2, y0 + q + 80);
  g.font = "400 30px system-ui, sans-serif";
  g.fillStyle = "#6b655c";
  g.fillText(amountText(l) + (l.username ? `  ·  ${l.username}@${l.domain || cleanHost($("host").value)}` : ""), W / 2, y0 + q + 130);
  c.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `paylink-${l.description.replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 30) || l.id}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, "image/png");
}

// ------------------------------------------------------------------ settings

function buildConfig() {
  const num = (id) => Number($(id).value);
  const key = $("inkey").value.trim();
  if (!cleanHost($("host").value)) throw new Error("Step 1: enter your LNbits server.");
  if (!/^[0-9a-f]{16,}$/i.test(key)) throw new Error("Step 1: paste the invoice/read key from LNbits.");
  if ($("linkPick").hidden) throw new Error("Step 1: press “Load my Pay Links” and pick one.");
  if (!$("ssid").value) throw new Error("Step 2: enter the Wi-Fi name.");
  const l = selectedLink();
  const onMs = Math.round(num("onSec") * 1000);
  if (!(onMs > 0)) throw new Error("Step 2: “Switch on for” must be more than 0 seconds.");
  // Price for "pay more = run longer": the Pay Link minimum if it is priced in sats.
  const price = l && !l.currency ? Math.max(1, Math.round(l.min)) : 1;
  return {
    ssid: $("ssid").value,
    password: $("password").value,
    host: cleanHost($("host").value),
    port: num("port") || 443,
    ssl: $("ssl").checked,
    inkey: key,
    link: l ? l.id : "",
    pin: num("pin"),
    activeLow: $("activeLow").checked,
    minSats: price,
    onMs,
    perUnit: $("perUnit").checked && !!l && !l.currency,
    maxMs: Math.max(onMs, Math.round(num("maxSec") * 1000)),
    memo: "",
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
    const wifiFail = link.waitFor((l) => l.startsWith("[wifi] not connected"), 40000).then(() => "wifi").catch(() => null);
    const wsOk = link.waitFor((l) => l.startsWith("[ws] connected"), 40000).then(() => "ok").catch(() => null);
    link.waitFor((l) => l.startsWith("[wifi] connected"), 40000).then(() => stepState("online", "run", "Wi-Fi OK, connecting to LNbits")).catch(() => {});
    await link.write("/reboot\n");
    const first = await Promise.race([wsOk, wifiFail]);
    if (first === "wifi") throw new Error("The ESP32 could not join the Wi-Fi. Check the name and password (2.4 GHz only) and press the button again.");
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
  $("host").value = c.host || "";
  $("pin").value = c.pin;
  $("onSec").value = (c.onMs || 5000) / 1000;
  setStatus("toolStatus", `Wi-Fi “${c.ssid}”, server ${c.host}, GPIO ${c.pin}${c.link ? ", Pay Link " + c.link : ""}`, "ok");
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
  $("btnLinks").disabled = busy;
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

  $("btnLinks").onclick = () => task(loadPayLinks, "linkStatus");
  $("paylink").onchange = showLink;
  $("btnPrint").onclick = downloadPrintable;
  $("btnSetup").onclick = () => task(setup, "fwInfo");
  $("btnAnother").onclick = () => task(another, "fwInfo");
  $("btnTest").onclick = () => task(testOutput, "toolStatus");
  $("btnRead").onclick = () => task(readSettings, "toolStatus");
  $("btnDisconnect").onclick = () => task(disconnect, "toolStatus");

  updateButtons();
  loadManifest();
  log("Ready.", "me");
}

init();

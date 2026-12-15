/*
 * Sabaidee Switch
 * ----------------
 * Turns a GPIO on when a Lightning payment arrives in an LNbits wallet.
 * No LNbits extension needed: the ESP32 listens to the LNbits *core*
 * wallet websocket   wss://<host>/api/v1/ws/<invoice_key>
 * which LNbits pushes to on every payment of that wallet.
 *
 * Configuration is stored in LittleFS (/switch.json) and written over USB
 * serial by the web flasher (site/). Serial protocol (115200 baud, one
 * command per line):
 *
 *   /ping                      -> /pong
 *   /info                      -> /info {"name":..,"version":..}
 *   /config-read               -> /config {...}   (or /config {})
 *   /config-clear              -> /ok clear       (starts a new upload)
 *   /config-append <chunk>     -> /ok append      (JSON text, sent in chunks)
 *   /config-save               -> /ok saved | /error <reason>
 *   /test <pin> <ms> <lowOn>   -> /ok test        (pulse a pin to check wiring)
 *   /reboot                    -> restarts into normal mode
 *
 * Config mode is entered when any byte arrives on serial during the first
 * BOOT_WINDOW_MS after reset, or when no valid config exists.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <LittleFS.h>
#include <ArduinoJson.h>
#include <WebSocketsClient.h>

#define FW_NAME "Sabaidee Switch"
#ifndef FW_VERSION
#define FW_VERSION "v1.3.0"
#endif

#define CONFIG_FILE "/switch.json"
#define CONFIG_TMP "/switch.tmp"
#define BOOT_WINDOW_MS 3000
#define STATUS_LED 2
#define MAX_OUTPUTS 8

// One thing people can pay for: a GPIO that switches on for onMs.
// key = the Pay Link username; the webhook sends "pay:<key>".
struct Output {
  String key;
  int pin = 13;
  uint32_t onMs = 5000;
};

struct Config {
  String ssid;
  String password;
  String host;          // e.g. demo.lnbits.com (no https://)
  uint16_t port = 443;
  bool ssl = true;
  String inkey;         // invoice/read key of the wallet
  int pin = 13;         // output GPIO
  bool activeLow = false;  // true for most relay modules
  uint32_t minSats = 21;   // smallest payment that triggers
  uint32_t onMs = 5000;    // how long to switch on
  bool perUnit = false;    // true: onMs for every minSats paid
  uint32_t maxMs = 60000;  // upper limit for one trigger
  String memo;             // optional: only react if memo contains this
  String link;             // optional: only react to this LNbits Pay Link id
  String channel;          // Lightning Address mode: secret websocket channel the
                           // Pay Link webhook posts "paid" to (no key needed)
  Output outs[MAX_OUTPUTS];
  uint8_t nOuts = 1;
};

Config cfg;
WebSocketsClient webSocket;

bool outOn[MAX_OUTPUTS] = {false};
uint32_t outOffAt[MAX_OUTPUTS] = {0};
bool wsConnected = false;

String recentHashes[8];
uint8_t recentIdx = 0;

// ---------------------------------------------------------------- helpers

bool isUsableOutputPin(int pin) {
  // ESP32 classic: 6-11 are the flash chip, 34-39 are input only.
  if (pin < 0 || pin > 33) return false;
  if (pin >= 6 && pin <= 11) return false;
  if (pin == 1 || pin == 3) return false;  // USB serial TX/RX
  if (pin == 20 || pin == 24 || pin == 28 || pin == 29 || pin == 30 || pin == 31) return false;
  return true;
}

void writePin(int pin, bool on, bool activeLow) {
  pinMode(pin, OUTPUT);
  digitalWrite(pin, (on != activeLow) ? HIGH : LOW);
}

void setOutput(uint8_t i, bool on) {
  outOn[i] = on;
  writePin(cfg.outs[i].pin, on, cfg.activeLow);
  Serial.println("[out] GPIO " + String(cfg.outs[i].pin) + (on ? " ON" : " OFF"));
}

bool usesPin(int pin) {
  for (uint8_t i = 0; i < cfg.nOuts; i++)
    if (cfg.outs[i].pin == pin) return true;
  return false;
}

String lower(String s) {
  s.toLowerCase();
  return s;
}

// ---------------------------------------------------------------- config

bool parseConfig(const String &text, Config &out, String &err) {
  JsonDocument doc;
  DeserializationError e = deserializeJson(doc, text);
  if (e) {
    err = String("bad json: ") + e.c_str();
    return false;
  }
  Config c;
  c.ssid = doc["ssid"] | "";
  c.password = doc["password"] | "";
  c.host = doc["host"] | "";
  c.port = doc["port"] | 443;
  c.ssl = doc["ssl"] | true;
  c.inkey = doc["inkey"] | "";
  c.pin = doc["pin"] | 13;
  c.activeLow = doc["activeLow"] | false;
  c.minSats = doc["minSats"] | 21;
  c.onMs = doc["onMs"] | 5000;
  c.perUnit = doc["perUnit"] | false;
  c.maxMs = doc["maxMs"] | 60000;
  c.memo = doc["memo"] | "";
  c.link = doc["link"] | "";
  c.link.trim();
  c.channel = doc["channel"] | "";
  c.channel.trim();

  JsonArray outs = doc["outputs"].as<JsonArray>();
  if (!outs.isNull() && outs.size() > 0) {
    if (outs.size() > MAX_OUTPUTS) { err = "too many outputs (max 8)"; return false; }
    c.nOuts = 0;
    for (JsonObject o : outs) {
      Output &x = c.outs[c.nOuts];
      x.key = o["key"] | "";
      x.key.trim();
      x.key.toLowerCase();
      x.pin = o["pin"] | -1;
      x.onMs = o["onMs"] | 5000;
      if (!isUsableOutputPin(x.pin)) { err = "pin cannot be used as output"; return false; }
      if (x.onMs == 0) { err = "on time must be more than 0"; return false; }
      for (uint8_t k = 0; k < c.nOuts; k++)
        if (c.outs[k].pin == x.pin) { err = "two choices use the same pin"; return false; }
      c.nOuts++;
    }
    c.pin = c.outs[0].pin;
    c.onMs = c.outs[0].onMs;
  } else {
    c.nOuts = 1;
    c.outs[0].key = "";
    c.outs[0].pin = c.pin;
    c.outs[0].onMs = c.onMs;
  }

  c.host.trim();
  c.host.replace("https://", "");
  c.host.replace("http://", "");
  c.host.replace("wss://", "");
  c.host.replace("ws://", "");
  int slash = c.host.indexOf('/');
  if (slash >= 0) c.host = c.host.substring(0, slash);
  c.inkey.trim();

  if (c.ssid.length() == 0) { err = "wifi name is empty"; return false; }
  if (c.host.length() == 0) { err = "lnbits host is empty"; return false; }
  if (c.channel.length() == 0 && c.inkey.length() < 16) { err = "set a lightning address channel or an invoice key"; return false; }
  if (c.channel.length() && c.channel.length() < 12) { err = "channel id too short"; return false; }
  if (!isUsableOutputPin(c.pin)) { err = "pin cannot be used as output"; return false; }
  if (c.minSats == 0) c.minSats = 1;
  if (c.onMs == 0) { err = "on time must be more than 0"; return false; }
  for (uint8_t i = 0; i < c.nOuts; i++)
    if (c.maxMs < c.outs[i].onMs) c.maxMs = c.outs[i].onMs;
  out = c;
  return true;
}

String readFile(const char *path) {
  File f = LittleFS.open(path, "r");
  if (!f) return "";
  String s = f.readString();
  f.close();
  return s;
}

bool loadConfig() {
  String text = readFile(CONFIG_FILE);
  if (text.length() == 0) {
    Serial.println("[cfg] no config saved yet");
    return false;
  }
  String err;
  if (!parseConfig(text, cfg, err)) {
    Serial.println("[cfg] config invalid: " + err);
    return false;
  }
  Serial.println("[cfg] loaded. host=" + cfg.host + " outputs=" + String(cfg.nOuts) + " first pin=" + String(cfg.pin) +
                 (cfg.link.length() ? " paylink=" + cfg.link : String("")) +
                 " minSats=" + String(cfg.minSats) + " onMs=" + String(cfg.onMs));
  return true;
}

// ---------------------------------------------------------------- config mode

void handleCommand(String line) {
  String raw = line;  // keep spaces inside config chunks
  line.trim();
  if (line.length() == 0) return;

  if (line == "/ping") {
    Serial.println("/pong");
  } else if (line == "/info") {
    JsonDocument d;
    d["name"] = FW_NAME;
    d["version"] = FW_VERSION;
    d["chip"] = ESP.getChipModel();
    Serial.print("/info ");
    serializeJson(d, Serial);
    Serial.println();
  } else if (line == "/config-read") {
    String text = readFile(CONFIG_FILE);
    text.replace("\n", "");
    Serial.println("/config " + (text.length() ? text : String("{}")));
  } else if (line == "/config-clear") {
    LittleFS.remove(CONFIG_TMP);
    File f = LittleFS.open(CONFIG_TMP, "w");
    if (f) f.close();
    Serial.println("/ok clear");
  } else if (line.startsWith("/config-append ")) {
    File f = LittleFS.open(CONFIG_TMP, "a");
    if (!f) {
      Serial.println("/error cannot open file");
      return;
    }
    f.print(raw.substring(raw.indexOf("/config-append ") + 15));
    f.close();
    Serial.println("/ok append");
  } else if (line == "/config-save") {
    String text = readFile(CONFIG_TMP);
    Config test;
    String err;
    if (!parseConfig(text, test, err)) {
      Serial.println("/error " + err);
      return;
    }
    LittleFS.remove(CONFIG_FILE);
    if (!LittleFS.rename(CONFIG_TMP, CONFIG_FILE)) {
      Serial.println("/error cannot save file");
      return;
    }
    cfg = test;
    Serial.println("/ok saved");
  } else if (line.startsWith("/test ")) {
    // /test <pin> <ms> <activeLow 0|1>
    int a = line.indexOf(' ');
    int b = line.indexOf(' ', a + 1);
    int c = line.indexOf(' ', b + 1);
    if (b < 0 || c < 0) {
      Serial.println("/error usage: /test <pin> <ms> <activeLow>");
      return;
    }
    int pin = line.substring(a + 1, b).toInt();
    uint32_t ms = line.substring(b + 1, c).toInt();
    bool low = line.substring(c + 1).toInt() == 1;
    if (!isUsableOutputPin(pin)) {
      Serial.println("/error pin cannot be used as output");
      return;
    }
    if (ms > 30000) ms = 30000;
    writePin(pin, true, low);
    delay(ms);
    writePin(pin, false, low);
    Serial.println("/ok test");
  } else if (line == "/reboot" || line == "/config-done") {
    Serial.println("/ok reboot");
    Serial.flush();
    delay(300);
    ESP.restart();
  } else {
    Serial.println("/error unknown command");
  }
}

void configModeForever() {
  Serial.println();
  Serial.println("[cfg] CONFIG MODE - waiting for commands from the web flasher");
  pinMode(STATUS_LED, OUTPUT);
  String buf;
  uint32_t lastBlink = 0;
  bool led = false;
  while (true) {
    while (Serial.available()) {
      char ch = (char)Serial.read();
      if (ch == '\n') {
        handleCommand(buf);
        buf = "";
      } else if (ch != '\r') {
        buf += ch;
        if (buf.length() > 600) buf = "";  // runaway line, drop it
      }
    }
    if (millis() - lastBlink > 150) {  // fast blink = config mode
      lastBlink = millis();
      led = !led;
      digitalWrite(STATUS_LED, led);
    }
    delay(2);
  }
}

bool serialActivityDuringBoot() {
  uint32_t start = millis();
  while (millis() - start < BOOT_WINDOW_MS) {
    if (Serial.available()) return true;
    delay(10);
  }
  return false;
}

// ---------------------------------------------------------------- payments

bool seenBefore(const String &hash) {
  if (hash.length() == 0) return false;
  for (auto &h : recentHashes)
    if (h == hash) return true;
  recentHashes[recentIdx] = hash;
  recentIdx = (recentIdx + 1) % 8;
  return false;
}

void runOutputFor(uint8_t i, uint32_t ms);

void handlePayment(uint8_t *payload, size_t length) {
  if (cfg.channel.length()) {
    // Lightning Address mode: the Pay Link webhook sends the text "paid".
    // "paid" -> first output; "pay:<key>" -> the output with that key.
    String msg;
    for (size_t i = 0; i < length && i < 80; i++) msg += (char)payload[i];
    msg.trim();
    msg.toLowerCase();
    if (msg == "paid") {
      Serial.println("[pay] payment signal received");
      runOutputFor(0, cfg.outs[0].onMs);
    } else if (msg.startsWith("pay:")) {
      String key = msg.substring(4);
      for (uint8_t i = 0; i < cfg.nOuts; i++) {
        if (cfg.outs[i].key == key) {
          Serial.println("[pay] payment for \"" + key + "\"");
          runOutputFor(i, cfg.outs[i].onMs);
          return;
        }
      }
      Serial.println("[pay] payment for \"" + key + "\" - no choice with that name, ignored");
    }
    return;
  }
  JsonDocument doc;
  if (deserializeJson(doc, payload, length)) {
    Serial.println("[ws] message is not json, ignored");
    return;
  }
  JsonVariant p = doc["payment"];
  if (p.isNull()) return;

  long long amountMsat = p["amount"] | 0LL;
  if (amountMsat <= 0) return;  // outgoing payment

  const char *status = p["status"] | "";
  if (strlen(status) && strcmp(status, "success") != 0) return;
  if (p["pending"].is<bool>() && p["pending"].as<bool>()) return;

  String hash = p["payment_hash"] | "";
  if (hash.length() == 0) hash = p["checking_id"] | "";
  if (seenBefore(hash)) return;

  uint32_t sats = amountMsat / 1000;
  String memo = p["memo"] | "";
  Serial.println("[pay] received " + String(sats) + " sats, memo: " + memo);

  if (cfg.link.length()) {
    String link = p["extra"]["link"] | "";
    if (link != cfg.link) {
      Serial.println("[pay] not from the selected Pay Link, ignored");
      return;
    }
  }
  if (cfg.memo.length() && lower(memo).indexOf(lower(cfg.memo)) < 0) {
    Serial.println("[pay] memo does not match filter, ignored");
    return;
  }
  if (sats < cfg.minSats) {
    Serial.println("[pay] below minimum of " + String(cfg.minSats) + " sats, ignored");
    return;
  }

  uint32_t ms = cfg.perUnit ? cfg.onMs * (sats / cfg.minSats) : cfg.onMs;
  runOutputFor(0, ms);
}

void runOutputFor(uint8_t i, uint32_t ms) {
  if (ms > cfg.maxMs) ms = cfg.maxMs;
  uint32_t now = millis();
  uint32_t from = outOn[i] ? outOffAt[i] : now;  // extend if already running
  uint32_t until = from + ms;
  if (until - now > cfg.maxMs) until = now + cfg.maxMs;
  outOffAt[i] = until;
  if (!outOn[i]) setOutput(i, true);
  Serial.println("[out] running for " + String(until - now) + " ms");
}

void onWsEvent(WStype_t type, uint8_t *payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      wsConnected = true;
      Serial.println("[ws] connected - waiting for payments");
      break;
    case WStype_DISCONNECTED:
      if (wsConnected) Serial.println("[ws] disconnected, retrying");
      wsConnected = false;
      break;
    case WStype_ERROR:
      Serial.println("[ws] error");
      break;
    case WStype_TEXT:
      handlePayment(payload, length);
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------- main

void setup() {
  Serial.begin(115200);
  delay(50);
  Serial.println();
  Serial.println(String(FW_NAME) + " " + FW_VERSION);

  if (!LittleFS.begin(true)) Serial.println("[fs] mount failed");

  Serial.println("[boot] send any key within 3 s for config mode");
  bool wantConfig = serialActivityDuringBoot();
  bool haveConfig = loadConfig();
  if (wantConfig || !haveConfig) configModeForever();

  for (uint8_t i = 0; i < cfg.nOuts; i++) setOutput(i, false);
  if (!usesPin(STATUS_LED)) pinMode(STATUS_LED, OUTPUT);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(cfg.ssid.c_str(), cfg.password.c_str());
  Serial.print("[wifi] connecting to " + cfg.ssid);
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED)
    Serial.println("[wifi] connected, ip " + WiFi.localIP().toString());
  else
    Serial.println("[wifi] not connected yet, will keep trying");

  String path = "/api/v1/ws/" + (cfg.channel.length() ? cfg.channel : cfg.inkey);
  Serial.println("[ws] " + String(cfg.ssl ? "wss://" : "ws://") + cfg.host + ":" +
                 String(cfg.port) + "/api/v1/ws/<" + String(cfg.channel.length() ? "channel" : "invoice key") + ">");
  if (cfg.ssl)
    webSocket.beginSSL(cfg.host.c_str(), cfg.port, path.c_str());
  else
    webSocket.begin(cfg.host.c_str(), cfg.port, path.c_str());
  webSocket.onEvent(onWsEvent);
  webSocket.setReconnectInterval(3000);
  webSocket.enableHeartbeat(15000, 5000, 2);
}

void loop() {
  webSocket.loop();

  for (uint8_t i = 0; i < cfg.nOuts; i++)
    if (outOn[i] && (int32_t)(millis() - outOffAt[i]) >= 0) setOutput(i, false);

  // status LED: solid = listening, slow blink = not connected
  if (!usesPin(STATUS_LED)) {
    bool led = wsConnected ? true : ((millis() / 700) % 2 == 0);
    digitalWrite(STATUS_LED, led);
  }

  // a "/reboot" or "/ping" from the web page also works in normal mode
  static String buf;
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n') {
      buf.trim();
      if (buf == "/reboot" || buf == "/config-done") {
        ESP.restart();
      } else if (buf == "/ping") {
        Serial.println("/pong-run");
      }
      buf = "";
    } else if (ch != '\r' && buf.length() < 100) {
      buf += ch;
    }
  }
}

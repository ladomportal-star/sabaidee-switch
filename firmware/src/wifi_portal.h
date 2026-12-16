// Wi-Fi setup hotspot: change the Wi-Fi name/password from a phone, no computer needed.
// Starts when the saved Wi-Fi does not work, when Wi-Fi is lost for 30 seconds,
// or when the BOOT button is held for 3 seconds. The page never shows the LNbits key.
#pragma once
#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <LittleFS.h>
#include <ArduinoJson.h>

#define PORTAL_TIMEOUT_MS (10UL * 60UL * 1000UL)
#define WIFI_LOST_MS (30UL * 1000UL)  // open the hotspot after the Wi-Fi is gone this long
#define BOOT_BUTTON 0

static WebServer portalServer(80);
static DNSServer portalDns;
static bool portalOn = false;
static uint32_t portalStarted = 0;
static bool portalStaPaused = false;
static uint32_t portalWifiOkSince = 0;
static String portalNetworks;  // <option> list from the last scan
static String portalSavedSsid;

String portalApName() {
  uint64_t mac = ESP.getEfuseMac();
  char tail[5];
  snprintf(tail, sizeof(tail), "%04X", (unsigned)((mac >> 32) & 0xFFFF));
#ifdef SOUNDBOX
  return String("Sabaidee-Soundbox-") + tail;
#else
  return String("Sabaidee-Switch-") + tail;
#endif
}

static String htmlEscape(const String &in) {
  String o;
  for (size_t i = 0; i < in.length(); i++) {
    char c = in[i];
    if (c == '&') o += "&amp;";
    else if (c == '<') o += "&lt;";
    else if (c == '>') o += "&gt;";
    else if (c == '"') o += "&quot;";
    else o += c;
  }
  return o;
}

// Change only ssid/password in the saved settings. Returns "" or an error text.
// Saves the Wi-Fi and (when sent) the switch time / minimum sats / soundbox volume.
// The key and Lightning Address are never shown or changed here.
String portalSaveWifi(const String &ssidIn, const String &passwordIn, bool keepPassword,
                      const String &onSecIn = "", const String &minSatsIn = "", const String &volumeIn = "") {
  String ssid = ssidIn;
  ssid.trim();
  if (ssid.length() == 0) return "Please enter the Wi-Fi name";
  if (ssid.length() > 32) return "Wi-Fi name is too long";
  if (passwordIn.length() > 0 && passwordIn.length() < 8) return "A Wi-Fi password has at least 8 characters";
  File f = LittleFS.open(CONFIG_FILE, "r");
  if (!f) return "This device has no settings yet - set it up from the website first";
  String text = f.readString();
  f.close();
  JsonDocument doc;
  if (deserializeJson(doc, text)) return "Saved settings are damaged - set it up from the website again";
  // same network + empty password = keep the saved password (e.g. only the time was changed)
  String savedSsid = doc["ssid"] | "";
  if (passwordIn.length() == 0 && ssid == savedSsid) keepPassword = true;
  doc["ssid"] = ssid;
  if (!keepPassword) doc["password"] = passwordIn;
  String v = onSecIn;
  v.trim();
  if (v.length()) {
    v.replace(",", ".");
    float sec = v.toFloat();
    if (sec < 0.1f || sec > 3600.0f) return "Seconds: use a number from 0.1 to 3600";
    doc["onMs"] = (long)(sec * 1000.0f + 0.5f);
  }
  v = minSatsIn;
  v.trim();
  if (v.length()) {
    for (size_t i = 0; i < v.length(); i++)
      if (v[i] < '0' || v[i] > '9') return "Minimum sats: use a whole number";
    long ms = v.toInt();
    if (ms < 1 || ms > 10000000) return "Minimum sats: use a number from 1 to 10,000,000";
    doc["minSats"] = ms;
  }
  v = volumeIn;
  v.trim();
  if (v.length()) {
    long vol = v.toInt();
    if (vol < 0 || vol > 100) return "Volume: 0 to 100";
    doc["volume"] = vol;
  }
  String out;
  serializeJson(doc, out);
  Config check;
  String err;
  if (!parseConfig(out, check, err)) return err;
  File w = LittleFS.open(CONFIG_FILE, "w");
  if (!w) return "Could not save";
  w.print(out);
  w.close();
  return "";
}

static void portalScan() {
  int n = WiFi.scanNetworks();
  portalNetworks = "";
  for (int i = 0; i < n && i < 20; i++) {
    String s = WiFi.SSID(i);
    if (s.length() == 0 || portalNetworks.indexOf("value=\"" + htmlEscape(s) + "\"") >= 0) continue;
    int bars = WiFi.RSSI(i) > -60 ? 3 : (WiFi.RSSI(i) > -75 ? 2 : 1);
    portalNetworks += "<option value=\"" + htmlEscape(s) + "\">" + htmlEscape(s) + " " + String(bars == 3 ? "▂▄▆" : bars == 2 ? "▂▄" : "▂") + "</option>";
  }
  WiFi.scanDelete();
}

static const char PORTAL_HEAD[] PROGMEM = R"(<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wi-Fi setup</title><style>
body{font-family:system-ui,sans-serif;background:#faf8f5;color:#1d1b18;margin:0;padding:22px}main{max-width:420px;margin:auto}
h1{font-size:22px;margin:0 0 4px}h1 span{color:#f2a900}p{color:#6b655c;margin:4px 0 16px}label{display:block;font-weight:600;margin:14px 0 4px}
input,select{width:100%;box-sizing:border-box;font-size:17px;padding:11px;border:1px solid #d9d2c7;border-radius:10px;background:#fff}
button{margin-top:18px;width:100%;font-size:18px;font-weight:700;padding:13px;border:0;border-radius:10px;background:#f2a900;color:#3a2a00}
.ok{background:#e9f7ef;color:#14532d;padding:14px;border-radius:10px}.err{background:#fdecea;color:#7a1f16;padding:12px;border-radius:10px}
.check{display:flex;gap:8px;align-items:center;font-weight:400}.check input{width:auto}small{color:#6b655c}</style></head><body><main>)";

static void portalPage(const String &msg, bool error) {
  String h = FPSTR(PORTAL_HEAD);
  h += "<h1>Sabaidee <span>";
#ifdef SOUNDBOX
  h += "Soundbox";
#else
  h += "Switch";
#endif
  h += "</span></h1><p>Wi-Fi and settings · ຕັ້ງຄ່າ</p>";
  if (msg.length()) h += "<div class=\"" + String(error ? "err" : "ok") + "\">" + htmlEscape(msg) + "</div>";
  h += "<form method=\"post\" action=\"/save\">";
  // networks found: pick one from the list; the name box only shows for "Other (hidden network)"
  if (portalNetworks.length()) {
    String opts = portalNetworks;
    String cur = "value=\"" + htmlEscape(portalSavedSsid) + "\"";
    bool curListed = portalSavedSsid.length() && opts.indexOf(cur) >= 0;
    if (curListed) opts.replace(cur, cur + " selected");
    h += "<label for=\"pick\">Wi-Fi network · ເຄືອຂ່າຍ <small>(2.4 GHz)</small></label>";
    h += "<select id=\"pick\">";
    if (!curListed) h += "<option value=\"\">– choose · ເລືອກ –</option>";
    h += opts + "<option value=\"__other__\">Other (hidden network) · ອື່ນໆ</option></select>";
    h += "<div id=\"sw\" style=\"display:none\">";
  } else {
    h += "<div id=\"sw\"><p><small>No Wi-Fi found nearby – type the name. · ບໍ່ພົບ Wi-Fi, ພິມຊື່ເອງ</small></p>";
  }
  h += "<label for=\"ssid\">Wi-Fi name · ຊື່ Wi-Fi</label><input id=\"ssid\" name=\"ssid\" autocomplete=\"off\" autocapitalize=\"none\" value=\"" + htmlEscape(portalSavedSsid) + "\"></div>";
  h += "<label for=\"pw\">Password · ລະຫັດຜ່ານ</label><input id=\"pw\" name=\"password\" type=\"password\" autocomplete=\"off\" placeholder=\"empty = keep the current password\">";
  h += "<label class=\"check\"><input type=\"checkbox\" name=\"keep\" value=\"1\"> Keep the current password · ໃຊ້ລະຫັດເກົ່າ</label>";
#ifdef SOUNDBOX
  h += "<label for=\"vol\">Volume · ລະດັບສຽງ <small id=\"volv\">" + String(cfg.volume) + "</small></label>";
  h += "<input id=\"vol\" name=\"volume\" type=\"range\" min=\"0\" max=\"100\" value=\"" + String(cfg.volume) + "\" oninput=\"document.getElementById('volv').textContent=this.value\">";
#else
  String sec = (cfg.onMs % 1000 == 0) ? String(cfg.onMs / 1000) : String(cfg.onMs / 1000.0, 1);
  h += "<label for=\"sec\">Switch on for (seconds) · ເປີດດົນ (ວິນາທີ)</label>";
  h += "<input id=\"sec\" name=\"onSec\" type=\"number\" inputmode=\"decimal\" step=\"0.1\" min=\"0.1\" max=\"3600\" value=\"" + sec + "\">";
  if (cfg.perUnit) h += "<p><small>“Longer for bigger payments” is on: this is the time for each minimum payment.</small></p>";
  h += "<label for=\"min\">Minimum payment (sats) · ຈ່າຍຕ່ຳສຸດ (sats)</label>";
  h += "<input id=\"min\" name=\"minSats\" type=\"number\" inputmode=\"numeric\" step=\"1\" min=\"1\" value=\"" + String(cfg.minSats) + "\">";
#endif
  h += "<button type=\"submit\">Save and restart · ບັນທຶກ</button></form>";
  h += "<p style=\"margin-top:18px\"><small>Your Lightning Address and key are never shown or changed here.</small></p></main>";
  h += "<script>(function(){var p=document.getElementById('pick'),s=document.getElementById('ssid'),w=document.getElementById('sw');if(!p)return;function u(f){if(p.value=='__other__'){w.style.display='block';if(f){s.value='';s.focus();}}else{w.style.display='none';s.value=p.value;}}p.onchange=function(){u(true)};u(false);})();</script></body></html>";
  portalServer.send(200, "text/html; charset=utf-8", h);
}

static void portalRedirect() {
  portalServer.sendHeader("Location", "http://192.168.4.1/", true);
  portalServer.send(302, "text/plain", "");
}

void portalStart(const char *why) {
  if (portalOn) return;
  Serial.println(String("[portal] starting (") + why + ")");
  WiFi.mode(WIFI_AP_STA);  // keep trying the saved Wi-Fi in the background
  portalScan();
  portalSavedSsid = cfg.ssid;
  String ap = portalApName();
  WiFi.softAP(ap.c_str());
  delay(100);
  portalDns.start(53, "*", WiFi.softAPIP());
  portalServer.on("/", HTTP_GET, []() { portalPage("", false); });
  portalServer.on("/save", HTTP_POST, []() {
    String err = portalSaveWifi(portalServer.arg("ssid"), portalServer.arg("password"), portalServer.hasArg("keep"),
                                portalServer.arg("onSec"), portalServer.arg("minSats"), portalServer.arg("volume"));
    if (err.length()) {
      portalPage(err, true);
      return;
    }
    portalPage("Saved! The device restarts and joins \"" + portalServer.arg("ssid") + "\". You can close this page.", false);
    Serial.println("[portal] settings saved (Wi-Fi " + portalServer.arg("ssid") + ") - restarting");
    delay(1500);
    ESP.restart();
  });
  portalServer.onNotFound(portalRedirect);  // phones open the page by themselves
  portalServer.begin();
  portalOn = true;
  portalStarted = millis();
#ifdef SOUNDBOX
  sbInit();
  sbChime();
  sbChime();  // two chimes = setup hotspot is open
#endif
  portalWifiOkSince = 0;
  Serial.println("[portal] hotspot \"" + ap + "\" is open - join it with a phone, the setup page opens (or visit http://192.168.4.1)");
}

static void portalStop() {
  if (portalStaPaused) { portalStaPaused = false; WiFi.setAutoReconnect(true); }
  portalServer.stop();
  portalDns.stop();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);
  portalOn = false;
  Serial.println("[portal] Wi-Fi works again - hotspot closed");
}

// call every loop()
void portalService() {
  static uint32_t pressedAt = 0;
  static uint32_t wifiDownSince = 0;
  // BOOT button held 3 s
  if (digitalRead(BOOT_BUTTON) == LOW) {
    if (!pressedAt) pressedAt = millis();
    else if (!portalOn && millis() - pressedAt > 3000) portalStart("BOOT button");
  } else {
    pressedAt = 0;
  }
  // Wi-Fi lost for 30 seconds
  if (WiFi.status() == WL_CONNECTED) wifiDownSince = 0;
  else if (!wifiDownSince) wifiDownSince = millis();
  else if (!portalOn && millis() - wifiDownSince > WIFI_LOST_MS) portalStart("Wi-Fi lost for 30 seconds");

  if (!portalOn) return;
  portalDns.processNextRequest();
  portalServer.handleClient();
  // a phone joined: stop searching for the old Wi-Fi so the hotspot stays stable
  if (WiFi.softAPgetStationNum() > 0 && WiFi.status() != WL_CONNECTED && !portalStaPaused) {
    WiFi.setAutoReconnect(false);
    WiFi.disconnect(false);
    portalStaPaused = true;
    Serial.println("[portal] phone connected - paused searching for the old Wi-Fi");
  }
  // the phone left without saving: look for the saved Wi-Fi again
  if (WiFi.softAPgetStationNum() == 0 && portalStaPaused) {
    portalStaPaused = false;
    WiFi.setAutoReconnect(true);
    WiFi.begin(cfg.ssid.c_str(), cfg.password.c_str());
    Serial.println("[portal] phone left - searching for the saved Wi-Fi again");
  }
  // close when Wi-Fi works and nobody is on the hotspot for 30 s
  if (WiFi.status() == WL_CONNECTED && WiFi.softAPgetStationNum() == 0) {
    if (!portalWifiOkSince) portalWifiOkSince = millis();
    else if (millis() - portalWifiOkSince > 30000UL) portalStop();
  } else {
    portalWifiOkSince = 0;
  }
  if (millis() - portalStarted > PORTAL_TIMEOUT_MS) {
    Serial.println("[portal] no change in 10 minutes - restarting to try the Wi-Fi again");
    ESP.restart();
  }
}

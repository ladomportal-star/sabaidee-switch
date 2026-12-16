#!/usr/bin/env python3
"""Patch the official LNbits LNPoS firmware (MIT) with a currency setting.

Changes (everything else stays official):
  * Settings screen: "1 USB  2 RESET  3 CURRENCY" - press 3 to pick the Online PoS currency.
  * The list comes from config_currencies (e.g. "LAK,THB,USD,sat", max 4), set on the website.
  * The chosen currency is saved on the device (/currency.txt) and kept after restarts.
  * Decimal places follow the currency (LAK, VND, JPY, KRW, sat = 0, others 2) -
    Offline PoS and ATM use the decimals of their own currency.
  * "sat" works without asking LNbits for a rate.
  * Online PoS fixes: the rate is a decimal (1 LAK was rounded to 0 sats), robust LNbits
    replies (HTTP/1.0, no chunked parsing), payment check sends the key, 20 s Wi-Fi start-up.
  * QR brightness (keys 1 / 4) is shown on the QR screen and remembered after restart.
  * ATM: with Wi-Fi the LNPoS checks LNbits every 3 s and shows WITHDRAWN + amount when the
    customer has taken the sats, then goes back to the amount screen by itself.
  * ATM currency choice: with several FOSSA devices (one per currency) the ATM asks
    "WITHDRAW IN" after the PIN (config_atm_list). Works offline.
  * Main menu: 0 = turn off (deep sleep, any key turns it on again).
  * Sleep/turn off wakes only on a real key press (rows held high, columns pulled down);
    the official wake pin floated, so moving the device turned it on.
  * Offline PoS is hidden while Wi-Fi works (Online PoS is used); it returns when Wi-Fi is gone.
  * The Settings screen waits 5 s for the key instead of 2 s.
  * Settings → 4 WIFI: the LNPoS opens a hotspot "LNPoS-XXXX"; join it with a phone and
    change the Wi-Fi name/password on a web page - no computer needed. * cancels.

usage: python3 patch_lnpos.py path/to/LNPoS/lnpos
"""
import sys
from pathlib import Path

src = Path(sys.argv[1])
ino = src / "lnpos.ino"
cfg = src / "100_config.ino"
s = ino.read_text()
c = cfg.read_text()


def rep(text, old, new, count=1):
    n = text.count(old)
    if n != count:
        sys.exit(f"patch anchor found {n}x (expected {count}): {old[:80]!r}")
    return text.replace(old, new)


s = rep(s, '#define VERSION "1.0.0"', '#define VERSION "1.0.0-sabaidee"')

s = rep(s, 'const char currencyItems[3][5] = {"sat", "USD", "EUR"};', '''String currencyItems[4] = {"sat", "USD", "EUR", ""};
int currencyCount = 3;
String currencyList = ""; // config_currencies, e.g. "LAK,THB,USD,sat"
#define CURRENCY_FILE "/currency.txt"''')

# currencyLoop uses the configured list
s = rep(s, "for (int i = 0; i < sizeof(currencyItems) / sizeof(currencyItems[0]); i++)",
        "for (int i = 0; i < currencyCount; i++)")
s = rep(s, "currencyItemNo %= sizeof(currencyItems) / sizeof(currencyItems[0]);",
        "currencyItemNo %= currencyCount;")

# helpers, placed right before currencyLoop()
s = rep(s, "void currencyLoop()\n{", '''String currencyDecimals(String cur)
{
  cur.toUpperCase();
  if (cur == "LAK" || cur == "VND" || cur == "JPY" || cur == "KRW" || cur == "IDR" ||
      cur == "KHR" || cur == "MMK" || cur == "SAT")
    return "0";
  return "2";
}

// build the currency list and restore the saved choice (after readFiles)
void applyCurrency()
{
  String list = currencyList;
  list.replace(" ", "");
  if (list == "" || list == "null")
    list = lnCurrency;
  currencyCount = 0;
  while (list.length() && currencyCount < 4)
  {
    int comma = list.indexOf(',');
    String item = comma < 0 ? list : list.substring(0, comma);
    list = comma < 0 ? "" : list.substring(comma + 1);
    if (item.length() && item != "default")
      currencyItems[currencyCount++] = item;
  }
  if (currencyCount == 0)
  {
    currencyItems[0] = "sat";
    currencyCount = 1;
  }
  File f = SPIFFS.open(CURRENCY_FILE);
  if (f)
  {
    String saved = f.readString();
    f.close();
    saved.trim();
    for (int i = 0; i < currencyCount; i++)
      if (currencyItems[i] == saved)
        lnCurrency = saved;
  }
  if (lnCurrency == "" || lnCurrency == "null")
    lnCurrency = currencyItems[0];
  if (lnCurrency != "default")
    fiatDecimalPlaces = currencyDecimals(lnCurrency);
  Serial.println("currency: " + lnCurrency + " (decimals " + fiatDecimalPlaces + ")");
}

void saveCurrency()
{
  File f = SPIFFS.open(CURRENCY_FILE, FILE_WRITE);
  if (f)
  {
    f.print(lnCurrency);
    f.close();
  }
  fiatDecimalPlaces = currencyDecimals(lnCurrency);
}

void currencyLoop()
{''')

# Settings screen: add "3 CURRENCY", wait 5 s
s = rep(s, 'error("   SETTINGS", "HOLD 1 FOR USB \\nHOLD 2 TO RESET", "");',
        'error("   SETTINGS", "1 USB   2 RESET", "3 CURRENCY 4 WIFI");')
s = rep(s, '''      int count = 0;
      while (count < 10)''', '''      int count = 0;
      while (count < 25)''')
s = rep(s, '''        if (key == '2')
        {
          ESP.restart();
        }''', '''        if (key == '2')
        {
          ESP.restart();
        }
        if (key == '4')
        {
          wifiSetupPortal();
        }
        if (key == '3')
        {
          currencyLoop();
          saveCurrency();
          error(" CURRENCY", "  " + lnCurrency, "  RESTARTING...");
          delay(1500);
          ESP.restart();
        }''')

# Online PoS: remember a currency picked from the "default" picker; right decimals
s = rep(s, '''  if (lnCurrency == "" || lnCurrency == "default")
  {
    currencyLoop();
  }''', '''  if (lnCurrency == "" || lnCurrency == "default")
  {
    currencyLoop();
    saveCurrency();
  }
  fiatDecimalPlaces = currencyDecimals(lnCurrency);''')

# Online PoS talks to LNbits through one robust helper (see lnbitsCall below):
#  * the rate is kept as a decimal (sats per 1 unit) - the official int rounds 1 LAK to 0 sats,
#    so every kip amount became 0 sats ("ZERO SATS")
#  * HTTP/1.0 so LNbits/proxies never send chunked replies (the official parser expected them)
#  * the payment check sends the key and uses the payment hash
#  * "sat" needs no rate
a = s.index("bool getSats()\n{")
b = s.index("String getValue(String data")
s = s[:a] + r"""bool getSats()
{
  if (lnCurrency == "sat")
  {
    converted = 1;
    return true;
  }
  String body;
  int st = lnbitsCall("POST", "/api/v1/conversion", "{\"amount\": 1000000, \"from_\": \"" + lnCurrency + "\", \"to\": \"sat\"}", invoice, body);
  if (st != 200) return false;
  JsonDocument doc;
  if (deserializeJson(doc, body)) return false;
  double sats = doc["sats"] | 0.0;
  if (sats <= 0) return false;
  converted = sats / 1000000.0;
  Serial.println("[lnbits] 1 " + lnCurrency + " = " + String(converted, 6) + " sats");
  return true;
}

bool getInvoice()
{
  String body;
  const String toPost = "{\"out\": false, \"amount\": " + String(noSats.toInt()) + ", \"memo\": \"Online PoS-" + String(random(1, 1000)) + "\"}";
  int st = lnbitsCall("POST", "/api/v1/payments", toPost, invoice, body);
  if (st < 0)
  {
    error("SERVER DOWN");
    delay(3000);
    return false;
  }
  if (st == 401 || st == 403)
  {
    error("WRONG KEY", "check the invoice key", "");
    delay(3000);
    return false;
  }
  if (st < 200 || st > 299) return false;
  JsonDocument doc;
  if (deserializeJson(doc, body)) return false;
  String req = doc["bolt11"] | "";
  if (req == "") req = doc["payment_request"] | "";
  String hash = doc["payment_hash"] | "";
  if (hash == "") hash = doc["checking_id"] | "";
  if (req == "" || hash == "") return false;
  req.toUpperCase();  // smaller QR code
  qrData = req;
  dataId = hash;
  Serial.println("[lnbits] invoice " + hash);
  return true;
}

bool checkInvoice()
{
  String body;
  int st = lnbitsCall("GET", "/api/v1/payments/" + dataId, "", invoice, body);
  if (st != 200) return true;  // keep waiting, try again
  JsonDocument doc;
  if (deserializeJson(doc, body)) return true;
  if (doc["paid"] | false) unConfirmed = false;
  return unConfirmed;
}

// Sabaidee: one HTTPS call to LNbits. Returns the HTTP status (-1 = cannot connect), body in out.
int lnbitsCall(String method, String path, String payload, String key, String &out)
{
  String server = lnbitsServer;
  server.trim();
  while (server.endsWith("/")) server.remove(server.length() - 1);
  if (!server.startsWith("http")) server = "https://" + server;
  return httpsCall(method, server + path, payload, key, out);
}

// Sabaidee: one HTTPS request to a full URL (HTTP/1.0, so never a chunked reply).
int httpsCall(String method, String url, String payload, String key, String &out)
{
  out = "";
  String host = url;
  host.trim();
  if (host.startsWith("https://")) host = host.substring(8);
  else if (host.startsWith("http://")) host = host.substring(7);
  String base = "/";
  int slash = host.indexOf('/');
  if (slash >= 0)
  {
    base = host.substring(slash);
    host = host.substring(0, slash);
  }
  int port = 443;
  int colon = host.indexOf(':');
  if (colon >= 0)
  {
    port = host.substring(colon + 1).toInt();
    host = host.substring(0, colon);
  }
  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(15);
  if (!client.connect(host.c_str(), port))
  {
    Serial.println("[lnbits] cannot connect to " + host);
    return -1;
  }
  String req = method + " " + base + " HTTP/1.0\r\nHost: " + host + "\r\nUser-Agent: LNPoS\r\nAccept: application/json\r\n";
  if (key != "") req += "X-Api-Key: " + key + "\r\n";
  if (method == "POST") req += "Content-Type: application/json\r\nContent-Length: " + String(payload.length()) + "\r\n";
  req += "Connection: close\r\n\r\n" + payload;
  client.print(req);
  String resp;
  uint32_t start = millis();
  while ((client.connected() || client.available()) && millis() - start < 15000)
  {
    while (client.available()) resp += (char)client.read();
    delay(2);
  }
  client.stop();
  int status = resp.startsWith("HTTP/") ? resp.substring(resp.indexOf(' ') + 1).toInt() : 0;
  int h = resp.indexOf("\r\n\r\n");
  if (h >= 0) out = resp.substring(h + 4);
  int q = base.indexOf('?');
  Serial.println("[http] " + method + " " + (q >= 0 ? base.substring(0, q) : base) + " -> " + String(status));
  if (status < 200 || status > 299) Serial.println(out.substring(0, 300));
  return status;
}

""" + s[b:]

s = rep(s, "int converted = 0;", "double converted = 0;  // sats per 1 unit of the currency (Sabaidee: was int)")
s = rep(s, "    noSats = String(converted * amountToShowNumber);", "    noSats = String((long)(converted * amountToShowNumber + 0.5));")
# give the Wi-Fi 20 s at start-up instead of 3 s
s = rep(s, "while (WiFi.status() != WL_CONNECTED && wifiCounter < 30)", "while (WiFi.status() != WL_CONNECTED && wifiCounter < 200)")

# Offline PoS and ATM: decimals of their own currency
s = rep(s, '''void lnurlPoSMain()
{
  inputs = "";''', '''void lnurlPoSMain()
{
  fiatDecimalPlaces = currencyDecimals(currencyPoS);
  inputs = "";''')
s = rep(s, '''void lnurlATMMain()
{
  pinToShow = "";''', '''void lnurlATMMain()
{
  fiatDecimalPlaces = currencyDecimals(currencyATM);
  pinToShow = "";''')

s = rep(s, "#include <ArduinoJson.h>", """#include <ArduinoJson.h>
#include <WebServer.h>
#include <DNSServer.h>""")

s += r'''

// ---------------------------------------------------------------- Wi-Fi setup hotspot (Sabaidee)
// Settings -> 4: change the Wi-Fi name/password from a phone. Keys and strings are never shown.

static String portalEsc(const String &in)
{
  String o;
  for (size_t i = 0; i < in.length(); i++)
  {
    char ch = in[i];
    if (ch == '&') o += "&amp;";
    else if (ch == '<') o += "&lt;";
    else if (ch == '>') o += "&gt;";
    else if (ch == '"') o += "&quot;";
    else o += ch;
  }
  return o;
}

// update only config_wifi_ssid / config_wifi_password in elements.json
String saveWifiToElements(String newSsid, String newPassword, bool keepPassword)
{
  newSsid.trim();
  if (newSsid.length() == 0) return "Please enter the Wi-Fi name";
  if (newPassword.length() > 0 && newPassword.length() < 8) return "A Wi-Fi password has at least 8 characters";
  File f = FlashFS.open(PARAM_FILE, "r");
  if (!f) return "No settings yet - set up the LNPoS from the website first";
  JsonDocument doc;
  DeserializationError e = deserializeJson(doc, f.readString());
  f.close();
  if (e) return "Saved settings are damaged - set it up from the website again";
  bool haveSsid = false, havePw = false;
  for (JsonObject elem : doc.as<JsonArray>())
  {
    const char *n = elem["name"];
    if (!n) continue;
    if (strcmp(n, "config_wifi_ssid") == 0) { elem["value"] = newSsid; haveSsid = true; }
    if (strcmp(n, "config_wifi_password") == 0) { if (!keepPassword) elem["value"] = newPassword; havePw = true; }
  }
  JsonArray arr = doc.as<JsonArray>();
  if (!haveSsid) { JsonObject o = arr.add<JsonObject>(); o["name"] = "config_wifi_ssid"; o["value"] = newSsid; }
  if (!havePw) { JsonObject o = arr.add<JsonObject>(); o["name"] = "config_wifi_password"; o["value"] = keepPassword ? "" : newPassword; }
  File w = FlashFS.open(PARAM_FILE, FILE_WRITE);
  if (!w) return "Could not save";
  serializeJson(doc, w);
  w.close();
  return "";
}

void wifiSetupPortal()
{
  uint64_t mac = ESP.getEfuseMac();
  char tail[5];
  snprintf(tail, sizeof(tail), "%04X", (unsigned)((mac >> 32) & 0xFFFF));
  String ap = String("LNPoS-") + tail;

  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_ORANGE, TFT_BLACK);
  tft.setTextSize(2);
  tft.setCursor(0, 8);
  tft.println("  - WIFI SETUP -");
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.println("Scanning...");

  WiFi.disconnect();
  WiFi.mode(WIFI_STA);
  delay(200);
  int n = -1;
  for (int tries = 0; tries < 3 && n < 0; tries++)  // a scan can fail right after disconnecting
  {
    n = WiFi.scanNetworks();
    if (n < 0) delay(300);
  }
  Serial.println("[portal] found " + String(n < 0 ? 0 : n) + " Wi-Fi networks");
  String options;
  for (int i = 0; i < n && i < 20; i++)
  {
    String name = WiFi.SSID(i);
    if (name.length() == 0 || options.indexOf("value=\"" + portalEsc(name) + "\"") >= 0) continue;
    options += "<option value=\"" + portalEsc(name) + "\">" + portalEsc(name) + "</option>";
  }
  WiFi.scanDelete();

  WiFi.mode(WIFI_AP);
  WiFi.softAP(ap.c_str());
  delay(100);
  DNSServer dns;
  dns.start(53, "*", WiFi.softAPIP());
  WebServer server(80);
  String message;
  bool messageIsError = false;
  bool saved = false;

  auto page = [&]() {
    String h = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>LNPoS Wi-Fi</title><style>"
               "body{font-family:system-ui,sans-serif;background:#faf8f5;color:#1d1b18;margin:0;padding:22px}main{max-width:420px;margin:auto}"
               "h1{font-size:22px;margin:0 0 4px}p{color:#6b655c}label{display:block;font-weight:600;margin:14px 0 4px}"
               "input,select{width:100%;box-sizing:border-box;font-size:17px;padding:11px;border:1px solid #d9d2c7;border-radius:10px;background:#fff}"
               "button{margin-top:18px;width:100%;font-size:18px;font-weight:700;padding:13px;border:0;border-radius:10px;background:#f2a900;color:#3a2a00}"
               ".ok{background:#e9f7ef;color:#14532d;padding:14px;border-radius:10px}.err{background:#fdecea;color:#7a1f16;padding:12px;border-radius:10px}"
               ".check{display:flex;gap:8px;align-items:center;font-weight:400}.check input{width:auto}</style></head><body><main>"
               "<h1>LNPoS Wi-Fi</h1><p>Change the Wi-Fi &middot; &#3739;&#3784;&#3773;&#3737; Wi-Fi</p>";
    if (message.length()) h += "<div class=\"" + String(messageIsError ? "err" : "ok") + "\">" + portalEsc(message) + "</div>";
    h += "<form method=\"post\" action=\"/save\">";
    if (options.length())
    {
      String opts = options;
      String cur = "value=\"" + portalEsc(ssid) + "\"";
      bool curListed = ssid.length() && opts.indexOf(cur) >= 0;
      if (curListed) opts.replace(cur, cur + " selected");
      h += "<label for=\"pick\">Wi-Fi network &middot; &#3776;&#3716;&#3767;&#3757;&#3714;&#3784;&#3762;&#3725; <small>(2.4 GHz)</small></label><select id=\"pick\">";
      if (!curListed) h += "<option value=\"\">&ndash; choose &ndash;</option>";
      h += opts + "<option value=\"__other__\">Other (hidden network)</option></select><div id=\"sw\" style=\"display:none\">";
    }
    else
    {
      h += "<div id=\"sw\"><p><small>No Wi-Fi found nearby &ndash; type the name.</small></p>";
    }
    h += "<label for=\"ssid\">Wi-Fi name</label><input id=\"ssid\" name=\"ssid\" autocomplete=\"off\" autocapitalize=\"none\" value=\"" + portalEsc(ssid) + "\"></div>"
         "<label for=\"p\">Password</label><input id=\"p\" name=\"password\" type=\"password\" autocomplete=\"off\">"
         "<label class=\"check\"><input type=\"checkbox\" name=\"keep\" value=\"1\"> Keep the current password</label>"
         "<button type=\"submit\">Save and restart</button></form>"
         "<p><small>Only the Wi-Fi changes. Your LNbits key, PoS and ATM settings stay as they are.</small></p></main><script>(function(){var p=document.getElementById('pick'),s=document.getElementById('ssid'),w=document.getElementById('sw');if(!p)return;function u(f){if(p.value=='__other__'){w.style.display='block';if(f){s.value='';s.focus();}}else{w.style.display='none';s.value=p.value;}}p.onchange=function(){u(true)};u(false);})();</script></body></html>";
    server.send(200, "text/html; charset=utf-8", h);
  };
  server.on("/", HTTP_GET, [&]() { message = ""; page(); });
  server.on("/save", HTTP_POST, [&]() {
    String err = saveWifiToElements(server.arg("ssid"), server.arg("password"), server.hasArg("keep"));
    if (err.length()) { message = err; messageIsError = true; page(); return; }
    message = "Saved! The LNPoS restarts and joins \"" + server.arg("ssid") + "\". You can close this page.";
    messageIsError = false;
    page();
    saved = true;
  });
  server.onNotFound([&]() { server.sendHeader("Location", "http://192.168.4.1/", true); server.send(302, "text/plain", ""); });
  server.begin();

  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_ORANGE, TFT_BLACK);
  tft.setCursor(0, 8);
  tft.println("  - WIFI SETUP -");
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.println("Phone: join Wi-Fi");
  tft.setTextColor(TFT_GREEN, TFT_BLACK);
  tft.println(" " + ap);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.println("Page opens, or go");
  tft.println(" to 192.168.4.1");
  tft.setCursor(0, 120);
  tft.print(" * CANCEL");
  Serial.println("[portal] hotspot " + ap + " open, page at http://192.168.4.1");

  uint32_t started = millis();
  while (true)
  {
    dns.processNextRequest();
    server.handleClient();
    if (saved)
    {
      delay(1500);
      error("   SAVED", " RESTARTING...", "");
      delay(1000);
      ESP.restart();
    }
    if (keypad.getKey() == '*' || millis() - started > 600000UL)
      ESP.restart();
    delay(2);
  }
}
'''

c = rep(c, '''      password = getJsonValue(doc, "config_wifi_password");''', '''      password = getJsonValue(doc, "config_wifi_password");
      currencyList = getJsonValue(doc, "config_currencies");
      applyCurrency();''')


# ---- screen & power features
# QR brightness: the official code saves the level (keys 1 / 4 on the QR screen) but never loads it
s = rep(s, """  logo();
  checkHardcoded();
  readFiles();""", """  logo();
  loadConfig();  // Sabaidee: restore the saved QR brightness
  checkHardcoded();
  readFiles();""")
# show the brightness keys on every QR screen (left of the QR code)
s = rep(s, """  tft.setCursor(0, 220);
  tft.setTextSize(2);
  tft.setTextColor(TFT_BLACK, TFT_WHITE);
  tft.print(" *MENU");
}""", """  qrKeyHint();
}""")
s = rep(s, """  tft.setCursor(0, 220);
  tft.setTextSize(2);
  tft.setTextColor(TFT_BLACK, TFT_WHITE);
  tft.println(message);
}""", """  qrKeyHint();
  if (message.indexOf("#") >= 0)
  {
    tft.setCursor(4, 122);
    tft.print("# = PIN");
  }
}""")
# main menu: 0 = turn off
s = rep(s, """void menuLoop()
{
  // footer/header
  tft.fillScreen(TFT_BLACK);""", """void menuLoop()
{
  // footer/header
  tft.fillScreen(TFT_BLACK);
  tft.setTextSize(1);
  tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
  tft.setCursor(180, 2);
  tft.print("0 = OFF");""")
s = rep(s, """      else if (key_val == "#")
      {
        selected = false;
        btnloop = false;
      }
      else
      {
        updateBatteryStatus();
        delay(100);
      }""", """      else if (key_val == "#")
      {
        selected = false;
        btnloop = false;
      }
      else if (key_val == "0")
      {
        powerOffDevice();  // returns only when cancelled
        selection = "";
        selected = false;
        btnloop = false;
      }
      else
      {
        updateBatteryStatus();
        delay(100);
      }""")
# Offline PoS only when Online PoS can't be used (no Wi-Fi / not set up)
s = rep(s, """  else if (menuItemCheck[0] == -1 && WiFi.status() == WL_CONNECTED)
  {
    menuItemCheck[0] = 1;
  }
""", """  else if (menuItemCheck[0] == -1 && WiFi.status() == WL_CONNECTED)
  {
    menuItemCheck[0] = 1;
  }
  // Sabaidee: with working Wi-Fi the Online PoS is used, so hide Offline PoS; it comes back without Wi-Fi
  if (secretPoS != "")
  {
    menuItemCheck[1] = (menuItemCheck[0] == 1) ? 0 : 1;
  }
  for (int i = 0; i < 5 && menuItemCheck[menuItemNo] != 1; i++)
  {
    menuItemNo = (menuItemNo + 1) % 5;
  }
""")

s += r"""

// ---------------------------------------------------------------- Sabaidee: QR key hint + turn off
void qrKeyHint()
{
  tft.setTextSize(1);
  tft.setTextColor(TFT_BLACK, qrScreenBgColour);
  tft.setCursor(4, 30);
  tft.print("BRIGHT");
  tft.setCursor(4, 44);
  tft.print("1 = +");
  tft.setCursor(4, 56);
  tft.print("4 = -");
  tft.setCursor(4, 110);
  tft.print("* = MENU");
}

void powerOffDevice()
{
  error("  TURN OFF?", " # = YES", " * = NO");
  bool yes = false;
  uint32_t asked = millis();
  while (millis() - asked < 10000)
  {
    char k = keypad.getKey();
    if (k == '#')
    {
      yes = true;
      break;
    }
    if (k == '*')
      break;
    delay(20);
  }
  if (!yes)
    return;
  sleepAnimation();
  if (isLilyGoKeyboard())
  {
    esp_sleep_enable_ext0_wakeup(GPIO_NUM_32, 1);  // any key wakes it
  }
  else
  {
    touchAttachInterrupt(T3, callback, 40);
    esp_sleep_enable_touchpad_wakeup();
  }
  WiFi.disconnect(true);
  tft.writecommand(TFT_DISPOFF);
  tft.writecommand(TFT_SLPIN);
#ifdef TFT_BL
  digitalWrite(TFT_BL, LOW);
#endif
  Serial.println("Turned off by the user");
  esp_deep_sleep_start();
}
"""


# ---- reliable wake from sleep / turn off
# The official code wakes on keypad column GPIO32 going HIGH, but in deep sleep nothing drives the
# rows and nothing pulls GPIO32 down: the pin floats, so moving or touching the device wakes it.
# Now: rows held HIGH through deep sleep, the three columns (RTC pins 33/32/25) pulled DOWN,
# wake when any column goes HIGH = only a real key press, and every key works.
s = rep(s, "          esp_sleep_enable_ext0_wakeup(GPIO_NUM_32, 1); // 1 = High, 0 = Low", "          keypadWakeSetup();")
s = rep(s, "    esp_sleep_enable_ext0_wakeup(GPIO_NUM_32, 1);  // any key wakes it", "    keypadWakeSetup();  // only a real key press wakes it")
s = rep(s, """void setup()
{
  Serial.begin(115200);
""", """void setup()
{
  keypadWakeRelease();  // Sabaidee: undo the sleep pin hold
  Serial.begin(115200);
""")
s = rep(s, "#include <ArduinoJson.h>", """#include <ArduinoJson.h>
#include "driver/rtc_io.h"
#include "driver/gpio.h"
""")
s += r"""

// ---------------------------------------------------------------- Sabaidee: keypad wake-up
void keypadWakeSetup()
{
  for (byte i = 0; i < rows; i++)
  {
    pinMode(rowPins[i], OUTPUT);
    digitalWrite(rowPins[i], HIGH);
    gpio_hold_en((gpio_num_t)rowPins[i]);
  }
  gpio_deep_sleep_hold_en();
  uint64_t mask = 0;
  for (byte i = 0; i < cols; i++)
  {
    gpio_num_t c = (gpio_num_t)colPins[i];
    rtc_gpio_init(c);
    rtc_gpio_set_direction(c, RTC_GPIO_MODE_INPUT_ONLY);
    rtc_gpio_pullup_dis(c);
    rtc_gpio_pulldown_en(c);
    mask |= (1ULL << colPins[i]);
  }
  esp_sleep_pd_config(ESP_PD_DOMAIN_RTC_PERIPH, ESP_PD_OPTION_ON);  // keep the pull-downs on
  esp_sleep_enable_ext1_wakeup(mask, ESP_EXT1_WAKEUP_ANY_HIGH);
}

void keypadWakeRelease()
{
  gpio_deep_sleep_hold_dis();
  for (byte i = 0; i < rows; i++)
    gpio_hold_dis((gpio_num_t)rowPins[i]);
  for (byte i = 0; i < cols; i++)
    rtc_gpio_deinit((gpio_num_t)colPins[i]);
}
"""


# ---- ATM: show when the customer has withdrawn
# The official ATM QR stays until * is pressed - the LNPoS never learns that the sats were taken.
# With Wi-Fi it now asks the FOSSA LNURL every 3 s; once LNbits answers "already claimed" it shows
# WITHDRAWN + the amount and goes back to the amount screen by itself.
s = rep(s, """          qrShowCodeLNURL(" *MENU");

          while (unConfirmed)
          {
            key_val = "";
            getKeypad(false, true, false, false);
            handleBrightnessAdjust(key_val, LNURLATM);

            if (key_val == "*")
            {
              unConfirmed = false;
            }
          }""", """          qrShowCodeLNURL(" *MENU");
          atmWaitHint();
          String atmUrl = preparedURL;
          String atmAmount = amountToShow + " " + currencyATM;
          uint32_t lastCheck = millis();
          bool claimed = false;

          while (unConfirmed)
          {
            key_val = "";
            getKeypad(false, true, false, false);
            handleBrightnessAdjust(key_val, LNURLATM);

            if (key_val == "*")
            {
              unConfirmed = false;
            }
            else if (WiFi.status() == WL_CONNECTED && millis() - lastCheck > 3000)
            {
              lastCheck = millis();
              if (atmIsClaimed(atmUrl))
              {
                claimed = true;
                break;
              }
            }
          }
          if (claimed)
          {
            Serial.println("[atm] withdrawn: " + atmAmount);
            tft.fillScreen(TFT_BLACK);
            tft.setTextSize(3);
            tft.setTextColor(TFT_GREEN, TFT_BLACK);
            tft.setCursor(10, 25);
            tft.println("WITHDRAWN");
            tft.setTextSize(2);
            tft.setTextColor(TFT_WHITE, TFT_BLACK);
            tft.setCursor(10, 70);
            tft.println(atmAmount);
            tft.setCursor(10, 110);
            tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
            tft.println("next customer...");
            timeOfLastInteraction = millis();
            delay(5000);
            inputs = "";
            dataIn = "";
            isATMMoneyNumber(true);
          }""")
s = rep(s, """  case LNURLATM:
    qrShowCodeLNURL(" *MENU");
    break;""", """  case LNURLATM:
    qrShowCodeLNURL(" *MENU");
    atmWaitHint();
    break;""")
# the ATM amount uses the ATM currency (official code used the Offline PoS currency here)
s = rep(s, """  int multipler = pow(10, 2);
  if (currencyPoS == "sat")""", """  int multipler = pow(10, 2);
  if ((selection == "ATM" ? currencyATM : currencyPoS) == "sat")""")
s += r"""

// ---------------------------------------------------------------- Sabaidee: ATM withdrawn check
void atmWaitHint()
{
  tft.setTextSize(1);
  tft.setTextColor(TFT_BLACK, qrScreenBgColour);
  tft.setCursor(4, 80);
  tft.print(WiFi.status() == WL_CONNECTED ? "WAITING.." : "NO WIFI");
  tft.setCursor(4, 92);
  tft.print(WiFi.status() == WL_CONNECTED ? "" : "* = DONE");
}

// true once LNbits says this withdraw QR was used
bool atmIsClaimed(String url)
{
  String body;
  if (httpsCall("GET", url, "", "", body) <= 0)
    return false;
  body.toLowerCase();
  return body.indexOf("already claimed") >= 0;
}
"""


# ---- ATM: choose the currency to withdraw
# A FOSSA voucher has no currency of its own (LNbits uses the FOSSA device's currency), so each
# currency is its own FOSSA device. config_atm_list = up to 4 ATM strings separated by ';'.
# With 2+ strings, the ATM asks "WITHDRAW IN" after the PIN. Works offline.
s = rep(s, """    else if (pinToShow == securityPin)
    {
      isATMMoneyNumber(true);""", """    else if (pinToShow == securityPin)
    {
      atmCurrencyPick();
      isATMMoneyNumber(true);""")
s = rep(s, "String currencyList = \"\";", "String currencyList = \"\";\nString atmList = \"\";  // Sabaidee: ATM strings, one per currency, ';'-separated")
s += r"""

// ---------------------------------------------------------------- Sabaidee: ATM currency choice
int atmCount()
{
  int n = 0;
  for (int i = 0; i < 4; i++)
    if (getValue(atmList, ';', i).length() > 0)
      n++;
  return n;
}

void applyAtmString(String atm)
{
  baseURLATM = getValue(atm, ',', 0);
  int apiPos = baseURLATM.indexOf("api");
  baseUrlAtmPage = baseURLATM.substring(0, apiPos) + "atm?lightning=";
  secretATM = getValue(atm, ',', 1);
  currencyATM = getValue(atm, ',', 2);
  fiatDecimalPlaces = currencyDecimals(currencyATM);
}

void atmCurrencyPick()
{
  int n = atmCount();
  if (n < 2)
    return;
  int sel = 0;
  for (int i = 0; i < n; i++)
    if (getValue(getValue(atmList, ';', i), ',', 2) == currencyATM)
      sel = i;
  while (true)
  {
    tft.fillScreen(TFT_BLACK);
    tft.setTextSize(2);
    tft.setTextColor(TFT_ORANGE, TFT_BLACK);
    tft.setCursor(0, 10);
    tft.println("  WITHDRAW IN");
    tft.setCursor(0, 40);
    for (int i = 0; i < n; i++)
    {
      tft.setTextColor(i == sel ? TFT_GREEN : TFT_WHITE, TFT_BLACK);
      tft.print(i == sel ? "-> " : "   ");
      tft.println(getValue(getValue(atmList, ';', i), ',', 2));
    }
    tft.setCursor(0, 120);
    tft.setTextColor(TFT_WHITE, TFT_BLACK);
    tft.print(" *NEXT #SELECT");
    char k = NO_KEY;
    while (k != '*' && k != '#')
    {
      k = keypad.getKey();
      delay(20);
    }
    timeOfLastInteraction = millis();
    if (k == '#')
    {
      applyAtmString(getValue(atmList, ';', sel));
      return;
    }
    sel = (sel + 1) % n;
  }
}
"""
c = rep(c, """      currencyList = getJsonValue(doc, "config_currencies");""", """      currencyList = getJsonValue(doc, "config_currencies");
      atmList = getJsonValue(doc, "config_atm_list");""")

ino.write_text(s)
cfg.write_text(c)
print("LNPoS patched: currency, Wi-Fi hotspot, Online PoS fixes, brightness, turn off, menu")

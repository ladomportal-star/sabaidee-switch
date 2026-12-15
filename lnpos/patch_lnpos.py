#!/usr/bin/env python3
"""Patch the official LNbits LNPoS firmware (MIT) with a currency setting.

Changes (everything else stays official):
  * Settings screen: "1 USB  2 RESET  3 CURRENCY" - press 3 to pick the Online PoS currency.
  * The list comes from config_currencies (e.g. "LAK,THB,USD,sat", max 4), set on the website.
  * The chosen currency is saved on the device (/currency.txt) and kept after restarts.
  * Decimal places follow the currency (LAK, VND, JPY, KRW, sat = 0, others 2) -
    Offline PoS and ATM use the decimals of their own currency.
  * "sat" works without asking LNbits for a rate.
  * The Settings screen waits 5 s for the key instead of 2 s.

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
        'error("   SETTINGS", "1 USB   2 RESET", "3 CURRENCY");')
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

# sat needs no conversion
s = rep(s, '''bool getSats()
{''', '''bool getSats()
{
  if (lnCurrency == "sat")
  {
    converted = 1;
    return true;
  }''')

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

c = rep(c, '''      password = getJsonValue(doc, "config_wifi_password");''', '''      password = getJsonValue(doc, "config_wifi_password");
      currencyList = getJsonValue(doc, "config_currencies");
      applyCurrency();''')

ino.write_text(s)
cfg.write_text(c)
print("LNPoS patched: currency setting added")

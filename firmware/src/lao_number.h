// Lao number reading for the soundbox: turns an amount into a list of word clips.
// Follows how Lao money amounts are read (thousands are grouped):
//   25,000 = ຊາວຫ້າພັນ   111,011 = ໜຶ່ງແສນ ສິບເອັດພັນ ສິບເອັດ   101 = ໜຶ່ງຮ້ອຍເອັດ
#pragma once
#include <stdint.h>

enum LaoWord : uint8_t {
  W_RECEIVED = 0,  // ໄດ້ຮັບ
  W_SATS,          // ແຊັດ
  W_READY,         // ພ້ອມຮັບເງິນແລ້ວ
  W_ZERO,          // ສູນ
  W_1, W_2, W_3, W_4, W_5, W_6, W_7, W_8, W_9,  // ໜຶ່ງ … ເກົ້າ
  W_ET,            // ເອັດ (a final 1 after a bigger number)
  W_SIP,           // ສິບ 10
  W_SAO,           // ຊາວ 20
  W_HOI,           // ຮ້ອຍ 100
  W_PHAN,          // ພັນ 1,000
  W_SAEN,          // ແສນ 100,000
  W_LAN,           // ລ້ານ 1,000,000
  W_COUNT
};

struct LaoWords {
  uint8_t w[48];
  uint8_t n = 0;
  void add(uint8_t x) { if (n < sizeof(w)) w[n++] = x; }
};

static inline uint8_t laoDigit(uint32_t d) { return (uint8_t)(W_1 + d - 1); }

// 0..99. A units 1 is read ເອັດ when anything was said before it (11, 21, 101 …).
static inline void laoTens(uint32_t x, bool somethingBefore, LaoWords &out) {
  uint32_t t = x / 10, u = x % 10;
  if (t == 1) out.add(W_SIP);
  else if (t == 2) out.add(W_SAO);
  else if (t > 2) { out.add(laoDigit(t)); out.add(W_SIP); }
  if (u == 1 && (t > 0 || somethingBefore)) out.add(W_ET);
  else if (u > 0) out.add(laoDigit(u));
}

// 0..999,999 ; `last` = this group ends the number (only then a final 1 can be ເອັດ)
static inline void laoBelowMillion(uint32_t r, bool somethingBefore, bool last, LaoWords &out) {
  uint8_t start = out.n;
  uint32_t saen = r / 100000;
  uint32_t thou = (r / 1000) % 100;
  uint32_t hund = (r / 100) % 10;
  uint32_t rest = r % 100;
  if (saen) { out.add(laoDigit(saen)); out.add(W_SAEN); }
  if (thou) { laoTens(thou, false, out); out.add(W_PHAN); }
  if (hund) { out.add(laoDigit(hund)); out.add(W_HOI); }
  if (rest) laoTens(rest, last && (somethingBefore || out.n > start), out);
}

static inline void laoNumber(uint32_t n, LaoWords &out) {
  if (n == 0) { out.add(W_ZERO); return; }
  bool before = false;
  if (n >= 1000000) {
    laoBelowMillion(n / 1000000, false, false, out);
    out.add(W_LAN);
    before = true;
  }
  laoBelowMillion(n % 1000000, before, true, out);
}

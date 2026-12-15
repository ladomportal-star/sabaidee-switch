// Soundbox: says "ໄດ້ຮັບ <amount> ແຊັດ" through a MAX98357A I2S amplifier.
// Wiring: MAX98357A BCLK -> GPIO26, LRC -> GPIO25, DIN -> GPIO22, VIN -> 5V, GND -> GND.
#pragma once
#include <Arduino.h>
#include <math.h>
#include <driver/i2s.h>
#include "lao_number.h"
#include "voice_lo.h"

#define SB_BCLK 26
#define SB_LRC 25
#define SB_DOUT 22
#define SB_READY_MARK 0xFFFFFFFFu

static bool sbReady = false;
static uint8_t sbVolume = 80;  // 0..100
static uint32_t sbQueue[8];
static uint8_t sbHead = 0, sbCount = 0;

static void sbInit() {
  if (sbReady) return;
  i2s_config_t c = {};
  c.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
  c.sample_rate = VOICE_RATE;
  c.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  c.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  c.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  c.intr_alloc_flags = 0;
  c.dma_buf_count = 8;
  c.dma_buf_len = 256;
  c.use_apll = false;
  c.tx_desc_auto_clear = true;
  if (i2s_driver_install(I2S_NUM_0, &c, 0, NULL) != ESP_OK) {
    Serial.println("[snd] I2S start failed");
    return;
  }
  i2s_pin_config_t p = {};
  p.mck_io_num = I2S_PIN_NO_CHANGE;
  p.bck_io_num = SB_BCLK;
  p.ws_io_num = SB_LRC;
  p.data_out_num = SB_DOUT;
  p.data_in_num = I2S_PIN_NO_CHANGE;
  i2s_set_pin(I2S_NUM_0, &p);
  i2s_zero_dma_buffer(I2S_NUM_0);
  sbReady = true;
}

// mono samples in, written as stereo frames, scaled by volume
static void sbWrite(const int16_t *s, size_t n) {
  if (!sbReady) return;
  int16_t buf[512];
  int32_t vol = (int32_t)sbVolume * sbVolume;  // 0..10000, feels linear to the ear
  size_t i = 0;
  while (i < n) {
    size_t k = 0;
    while (k < 256 && i < n) {
      int16_t v = (int16_t)(((int32_t)s[i++] * vol) / 10000);
      buf[2 * k] = v;
      buf[2 * k + 1] = v;
      k++;
    }
    size_t written;
    i2s_write(I2S_NUM_0, buf, k * 4, &written, portMAX_DELAY);
  }
}

static void sbSilence(uint32_t ms) {
  static const int16_t zero[160] = {0};
  uint32_t n = ms * (VOICE_RATE / 1000);
  while (n) {
    uint32_t k = n > 160 ? 160 : n;
    sbWrite(zero, k);
    n -= k;
  }
}

static void sbTone(float hz, uint32_t ms) {
  int16_t b[160];
  uint32_t total = ms * (VOICE_RATE / 1000), done = 0;
  while (done < total) {
    uint32_t k = total - done > 160 ? 160 : total - done;
    for (uint32_t j = 0; j < k; j++) {
      float t = (float)(done + j) / VOICE_RATE;
      float env = expf(-6.0f * t / (ms / 1000.0f));  // bell-like fade
      b[j] = (int16_t)(sinf(2 * PI * hz * t) * 14000 * env);
    }
    sbWrite(b, k);
    done += k;
  }
}

static void sbChime() {
  sbTone(1318.5f, 160);  // E6
  sbTone(1046.5f, 260);  // C6
}

static void sbWord(uint8_t w) {
  if (w < W_COUNT) sbWrite(VOICE_CLIPS[w].data, VOICE_CLIPS[w].len);
}

static void sbSayAmount(uint32_t sats) {
  sbInit();
  sbChime();
  sbSilence(80);
  sbWord(W_RECEIVED);
  sbSilence(30);
  LaoWords o;
  laoNumber(sats, o);
  for (uint8_t i = 0; i < o.n; i++) sbWord(o.w[i]);
  sbSilence(30);
  sbWord(W_SATS);
  sbSilence(200);
}

static void sbSayReady() {
  sbInit();
  sbChime();
  sbSilence(60);
  sbWord(W_READY);
  sbSilence(200);
}

static void sbEnqueue(uint32_t v) {
  if (sbCount == 8) return;  // too many at once: drop
  sbQueue[(sbHead + sbCount) % 8] = v;
  sbCount++;
}

// call from loop(): speaks one queued item
static void sbService() {
  if (!sbCount) return;
  uint32_t v = sbQueue[sbHead];
  sbHead = (sbHead + 1) % 8;
  sbCount--;
  if (v == SB_READY_MARK) sbSayReady();
  else sbSayAmount(v);
}

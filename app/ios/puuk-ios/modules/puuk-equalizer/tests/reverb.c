#include "../ios/ReverbDSP.h"
#include <assert.h>
#include <math.h>
#include <string.h>

static double impulseTail(unsigned rate, unsigned percent, unsigned channel) {
  PUReverb *reverb = PUReverbCreate(rate, channel);
  assert(reverb);
  enum { block = 128 };
  double early = 0, late = 0;
  for (unsigned start = 0; start < rate * 2; start += block) {
    float stereo[block * 2];
    for (unsigned i = 0; i < block; ++i) {
      stereo[i * 2] = start + i == 1024 ? .5f : 0;
      stereo[i * 2 + 1] = -.375f;
    }
    PUReverbProcess(reverb, stereo, block, 2, percent, PUReverbDefaults);
    for (unsigned i = 0; i < block; ++i) {
      const float sample = stereo[i * 2];
      assert(isfinite(sample) && fabsf(sample) <= 1);
      assert(stereo[i * 2 + 1] == -.375f);
      if (start + i == 1024) {
        assert(fabsf(sample - .5f * (1 - percent / 100.f)) < 1e-6f);
      } else if (start < rate / 2) {
        early += sample * sample;
      } else if (start >= rate) {
        late += sample * sample;
      }
    }
  }
  assert(late <= early * .001);
  PUReverbDestroy(reverb);
  return early;
}

typedef struct {
  unsigned onset;
  double lateEnergy, highEnergy;
} Response;

static Response measure(PUReverbSettings settings) {
  enum { rate = 48000, block = 128 };
  PUReverb *r = PUReverbCreate(rate, 0);
  assert(r);
  Response result = {0};
  float previous = 0;
  for (unsigned start = 0; start < rate * 2; start += block) {
    float samples[block] = {0};
    if (!start) samples[0] = 1;
    PUReverbProcess(r, samples, block, 1, 100, settings);
    for (unsigned i = 0; i < block; ++i) {
      const unsigned time = start + i;
      const float s = samples[i];
      assert(isfinite(s) && fabsf(s) <= 1);
      if (time && !result.onset && s != 0) result.onset = time;
      if (time >= rate / 2) result.lateEnergy += s * s;
      if (time >= rate / 10) result.highEnergy += (s - previous) * (s - previous);
      previous = s;
    }
  }
  PUReverbDestroy(r);
  return result;
}

static void checkParameters(void) {
  const Response original = measure(PUReverbDefaults);
  assert(original.onset == lround(.0297 * 48000));
  PUReverbSettings settings = PUReverbDefaults;
  settings.roomSize = 0;
  assert(measure(settings).onset < original.onset);
  settings.roomSize = 100;
  assert(measure(settings).onset > original.onset);
  settings = PUReverbDefaults;
  settings.preDelayMs = 120;
  assert(measure(settings).onset == original.onset + 120 * 48);
  settings = PUReverbDefaults;
  settings.decayTenths = 2;
  assert(measure(settings).lateEnergy < original.lateEnergy);
  settings.decayTenths = 40;
  assert(measure(settings).lateEnergy > original.lateEnergy);
  settings = PUReverbDefaults;
  settings.brightness = 0;
  assert(measure(settings).highEnergy < original.highEnergy);
  settings.brightness = 100;
  assert(measure(settings).highEnergy > original.highEnergy);
}

static void checkLiveChanges(void) {
  PUReverb *r = PUReverbCreate(48000, 1);
  assert(r);
  const PUReverbSettings shortRoom = {0, 2, 0, 0}, longRoom = {100, 40, 100, 120};
  float buffer[128], previous = 0;
  for (int i = 0; i < 1000; ++i) {
    for (int j = 0; j < 128; ++j) buffer[j] = .05f;
    PUReverbProcess(r, buffer, 128, 1, 100, (i % 5 < 2) ? shortRoom : longRoom);
    for (int j = 0; j < 128; ++j) {
      assert(isfinite(buffer[j]) && fabsf(buffer[j]) <= 1);
      if (i > 500) assert(fabsf(buffer[j] - previous) < .01f);
      previous = buffer[j];
    }
  }
  PUReverbDestroy(r);
}

// A ramp that reaches its target inside a block must sound identical to
// the same ramp followed by blocks that start at the steady mix.
static void checkBlockBoundaries(unsigned rate) {
  const unsigned levels[] = {1, 37, 100, 50, 0, 100, 3, 0};
  PUReverb *whole = PUReverbCreate(rate, 1);
  PUReverb *parts = PUReverbCreate(rate, 1);
  assert(whole && parts);
  enum { frames = 4096 };
  float a[2 * frames], b[2 * frames];
  for (size_t level = 0; level < sizeof levels / sizeof levels[0]; ++level) {
    for (unsigned i = 0; i < frames; ++i) {
      a[2*i] = -.375f;
      a[2*i+1] = (float)((int)(i % 31) - 15) / 32;
    }
    memcpy(b, a, sizeof a);
    PUReverbProcess(whole, a + 1, frames, 2, levels[level], PUReverbDefaults);
    for (unsigned i = 0; i < frames; i += 64)
      PUReverbProcess(parts, b + 2*i + 1, 64, 2, levels[level], PUReverbDefaults);
    assert(!memcmp(a, b, sizeof a));
  }
  PUReverbDestroy(whole);
  PUReverbDestroy(parts);
}

int main(void) {
  checkParameters();
  checkLiveChanges();
  const unsigned rates[] = {44100, 48000, 96000};
  for (size_t i = 0; i < sizeof rates / sizeof rates[0]; ++i) {
    checkBlockBoundaries(rates[i]);
    for (unsigned channel = 0; channel < 2; ++channel) {
      assert(impulseTail(rates[i], 0, channel) == 0);
      double half = impulseTail(rates[i], 50, channel);
      double full = impulseTail(rates[i], 100, channel);
      assert(half > 0 && fabs(full - 4 * half) < 1e-6);
    }
  }

  PUReverb *r = PUReverbCreate(48000, 0);
  assert(r);
  float buffer[512] = {1};
  PUReverbProcess(r, buffer, 512, 1, 100, PUReverbDefaults);
  memset(buffer, 0, sizeof buffer);
  PUReverbProcess(r, buffer, 512, 1, 0, PUReverbDefaults);
  // Turning off completes its short fade. Re-enabling cannot recall the tail.
  for (int i = 0; i < 8; ++i) {
    PUReverbProcess(r, buffer, 512, 1, 100, PUReverbDefaults);
    for (int j = 0; j < 512; ++j) assert(buffer[j] == 0);
  }
  buffer[0] = 1;
  PUReverbProcess(r, buffer, 512, 1, 100, PUReverbDefaults);
  PUReverbReset(r);
  memset(buffer, 0, sizeof buffer);
  for (int i = 0; i < 8; ++i) {
    PUReverbProcess(r, buffer, 512, 1, 100, PUReverbDefaults);
    for (int j = 0; j < 512; ++j) assert(buffer[j] == 0);
  }
  PUReverbDestroy(r);
  return 0;
}

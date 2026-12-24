#include "ReverbDSP.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

// Four parallel combs and two series allpasses (Schroeder reverberator).
enum { combCount = 4, preDelayIndex = 6, lineCount = 7 };
static const double seconds[preDelayIndex] = {.0297, .0371, .0411, .0437, .005, .0017};

typedef struct {
  float *buffer;
  size_t length, cursor, filled;
} DelayLine;

typedef struct {
  size_t comb[combCount], preDelay;
  float feedback, brightness, gain;
} Room;

struct PUReverb {
  DelayLine lines[lineCount];
  float lowpass[combCount];
  float mix, mixStep;
  double rate, stereoOffset;
  PUReverbSettings settings;
  Room previous, current;
  size_t fade, fadeFrames;
  float storage[];
};

PUReverb *PUReverbCreate(double sampleRate, unsigned channel) {
  if (!(sampleRate >= 1000 && sampleRate <= 768000)) return NULL;
  // Reserve the largest room and pre-delay once, outside the render callback.
  const double offset = (channel % 2) * .00052;
  size_t lengths[lineCount], total = 0;
  for (int i = 0; i < lineCount; ++i) {
    const double duration = i == preDelayIndex ? .120 :
      (seconds[i] + offset) * (i < combCount ? 1.5 : 1);
    lengths[i] = (size_t)lround(sampleRate * duration);
    total += lengths[i];
  }
  PUReverb *r = calloc(1, sizeof(*r) + total * sizeof(float));
  if (!r) return NULL;
  float *buffer = r->storage;
  for (int i = 0; i < lineCount; ++i) {
    r->lines[i].buffer = buffer;
    r->lines[i].length = lengths[i];
    buffer += lengths[i];
  }
  r->rate = sampleRate;
  r->stereoOffset = offset;
  r->mixStep = (float)(1.0 / (.01 * sampleRate));
  r->fadeFrames = (size_t)lround(.015 * sampleRate);
  return r;
}

void PUReverbDestroy(PUReverb *r) { free(r); }

void PUReverbReset(PUReverb *r) {
  if (!r) return;
  for (int i = 0; i < lineCount; ++i) {
    r->lines[i].cursor = r->lines[i].filled = 0;
  }
  for (int i = 0; i < combCount; ++i) r->lowpass[i] = 0;
  r->mix = 0;
  r->fade = 0;
}

static Room makeRoom(const PUReverb *r, PUReverbSettings settings) {
  const double scale = .5 + fmin(100, settings.roomSize) / 100;
  Room room;
  for (int i = 0; i < combCount; ++i) {
    room.comb[i] = (size_t)lround(r->rate * ((seconds[i] + r->stereoOffset) * scale));
  }
  room.preDelay = (size_t)lround(r->rate * (fmin(120, settings.preDelayMs) / 1000));
  // The original .74 feedback gives about 0.9 s of decay. Compensate for the
  // number of round trips as room size changes, keeping the same default sound.
  const float decay = fmaxf(2, fminf(40, settings.decayTenths));
  room.feedback = powf(.74f, (float)(9 * scale) / decay);
  room.gain = .25f * fminf(1, sqrtf((1 - room.feedback * room.feedback) / (1 - .74f * .74f)));
  const float tone = fminf(100, settings.brightness) - 50;
  room.brightness = .65f + tone * (tone < 0 ? .012f : .007f);
  return room;
}

static inline float readLine(const DelayLine *line, size_t delay) {
  if (line->filled < delay) return 0;
  const size_t end = line->cursor < delay ? line->cursor + line->length : line->cursor;
  return line->buffer[end - delay];
}

static inline void writeLine(DelayLine *line, float value) {
  line->buffer[line->cursor] = value;
  if (++line->cursor == line->length) line->cursor = 0;
  if (line->filled < line->length) ++line->filled;
}

static inline float blend(float current, float previous, float fade) {
  return current + fade * (previous - current);
}

void PUReverbProcess(PUReverb *r, float *samples, size_t frames,
                     size_t stride, unsigned mixPercent, PUReverbSettings settings) {
  if (!r || (!mixPercent && r->mix == 0)) return;
  // Crossfade fixed delay taps instead of moving the read head (pitch bend).
  // While fading, coalesce slider updates until the next available block.
  if (!r->fade && (!r->mix || memcmp(&settings, &r->settings, sizeof settings))) {
    r->previous = r->current;
    r->current = makeRoom(r, settings);
    r->settings = settings;
    r->fade = r->mix ? r->fadeFrames : 0;
  }
  const Room *room = &r->current, *old = &r->previous;
  const float target = fminf(100, mixPercent) * .01f;
  for (size_t i = 0; i < frames; ++i, samples += stride) {
    const float delta = target - r->mix;
    if (delta != 0) {
      r->mix += fminf(r->mixStep, fmaxf(-r->mixStep, delta));
      if (r->mix == 0) {
        PUReverbReset(r);
        return;
      }
    }
    const float dry = *samples;
    DelayLine *pre = &r->lines[preDelayIndex];
    float input = room->preDelay ? readLine(pre, room->preDelay) : dry;
    float feedback = room->feedback, brightness = room->brightness, gain = room->gain;
    float fade = 0;
    if (r->fade) {
      fade = (float)r->fade-- / r->fadeFrames;
      input = blend(input, old->preDelay ? readLine(pre, old->preDelay) : dry, fade);
      feedback = blend(feedback, old->feedback, fade);
      brightness = blend(brightness, old->brightness, fade);
      gain = blend(gain, old->gain, fade);
    }
    writeLine(pre, dry);
    float wet = 0;
    for (int j = 0; j < combCount; ++j) {
      DelayLine *line = &r->lines[j];
      float echo = readLine(line, room->comb[j]);
      if (fade) echo = blend(echo, readLine(line, old->comb[j]), fade);
      r->lowpass[j] += brightness * (echo - r->lowpass[j]);
      writeLine(line, input + feedback * r->lowpass[j]);
      wet += echo;
    }
    wet *= gain;
    for (int j = combCount; j < preDelayIndex; ++j) {
      DelayLine *line = &r->lines[j];
      const float delayed = readLine(line, line->length);
      const float output = delayed - .5f * wet;
      writeLine(line, wet + .5f * output);
      wet = output;
    }
    *samples = fmaxf(-1, fminf(1, dry + r->mix * (wet - dry)));
  }
}

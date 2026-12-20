#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct PUReverb PUReverb;

// Published together so every channel sees the same room for an audio block.
typedef struct {
  uint8_t roomSize, decayTenths, brightness, preDelayMs;
} PUReverbSettings;

static const PUReverbSettings PUReverbDefaults = {50, 9, 50, 0};

// One instance per channel, owned by the audio tap.
PUReverb *PUReverbCreate(double sampleRate, unsigned channel);
void PUReverbDestroy(PUReverb *reverb);
void PUReverbReset(PUReverb *reverb);
void PUReverbProcess(PUReverb *reverb, float *samples, size_t frames,
                     size_t stride, unsigned mixPercent, PUReverbSettings settings);

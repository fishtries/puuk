import { volumeAmber, volume, blur, highlights, overhead, compose } from './shaders';

const vertex = `
attribute vec2 position;
varying highp vec2 uv;
void main(){
  uv = position * .5 + .5;
  gl_Position = vec4(position, 0., 1.);
}`;

// Header light relative to the amber and pink reference palettes.
const sky = [
  [1, 1, 1], [1, 1, 1], [1, 1.15, 1.3],
  [0.7, 1, 2.3], [1, 2.1, 1.5], [0.11, 2.5, 2.2],
  [0.26, 1.13, 1.85], [0.96, 2.58, 0.7], [0.13, 2.6, 2.15],
  [1.18, 0.84, 0.55], [1.22, 2.06, 0.65], [1.17, 0.82, 1.43], [0.81, 2.65, 0.39],
];

const transitionMs = 2400;
const loadingSweepMs = 3000;
const loadingSweepIntervalMs = 5000;

// Idle frames reuse the same weight vector and GPU uniforms. Never mutate
// these vectors: a tap may also retain one as its starting state.
const resting = sky.map((_, index) => sky.map((_, i) => Number(i === index)));

export function createWave(initial, presets = resting) {
  'worklet';
  let base = initial;
  let target = initial;
  const changes = [];
  return (time, selected) => {
    while (changes.length && time - changes[0].start >= transitionMs) {
      base = changes.shift().to;
    }

    // Each switch transfers weight from the preceding genre on its own
    // smoothstep curve. A new switch starts with zero slope, so the existing
    // folds keep their velocity. Old genres expire even on repeated skips.
    let weights = presets[base];
    if (changes.length) {
      weights = weights.slice();
      let from = base;
      for (let i = 0; i < changes.length; i++) {
        const { start, to } = changes[i];
        const t = (time - start) / transitionMs;
        const amount = t * t * (3 - 2 * t);
        weights[from] -= amount;
        weights[to] += amount;
        from = to;
      }
    }
    if (selected !== target) {
      changes.push({ start: time, to: selected });
      target = selected;
    }
    return weights;
  };
}

// Integrate speed instead of scaling elapsed time: pausing at any point
// must keep the folds where they are. Genre transitions use real time.
export function createMotionClock() {
  'worklet';
  let lastTime = 0;
  let elapsed = 0;
  let speed;
  const smoothingMs = 320;
  return (now, isPlaying) => {
    const target = isPlaying ? 1 : 0.35;
    const delta = now - lastTime;
    lastTime = now;
    speed ??= target;
    const decay = Math.exp(-delta / smoothingMs);
    elapsed += target * delta + (speed - target) * smoothingMs * (1 - decay);
    speed = target + (speed - target) * decay;
    return elapsed;
  };
}

export function createRenderer(gl, initial) {
  'worklet';
  const motionClock = createMotionClock();
  // Preserve reference equality for the fast amber path across worklet closures.
  const wave = createWave(initial, resting);
  function shader(type, source) {
    const object = gl.createShader(type);
    gl.shaderSource(object, source);
    gl.compileShader(object);
    if (!gl.getShaderParameter(object, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(object));
    }
    return object;
  }
  const triangle = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, triangle);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const vs = shader(gl.VERTEX_SHADER, vertex);
  function program(source, names) {
    const id = gl.createProgram();
    const fs = shader(gl.FRAGMENT_SHADER, source);
    gl.attachShader(id, vs);
    gl.attachShader(id, fs);
    gl.linkProgram(id);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(id, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(id));
    }
    const position = gl.getAttribLocation(id, 'position');
    // GLView owns this context. Every program uses the same fullscreen triangle.
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const uniforms = {};
    for (const name of names) uniforms[name] = gl.getUniformLocation(id, name);
    return { id, uniforms };
  }
  // Bind each render target to its own texture unit once. Eight units fit
  // the WebGL minimum; each pass reads only earlier targets.
  function target(unit, width, height) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Aurora framebuffer unavailable');
    }
    return { unit, width, height, buffer };
  }
  function destination(target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.buffer);
    gl.viewport(0, 0, target.width, target.height);
  }
  const draw = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
  const fieldInputs = ['timeAngle', 'loading', 'verticalScale', 'distant'];
  const amberField = program(volumeAmber, fieldInputs);
  // Compile before playback can retarget the wave. The first draw primes
  // the full pipeline, then steady amber frames use the cheaper shader.
  const field = program(volume, [...fieldInputs, 'first', 'second', 'genres', 'styles', 'clocks']);
  const extract = program(highlights, ['source', 'distantMap', 'distantWeight']);
  const glow = program(blur, ['source', 'direction']);
  const skyLight = program(overhead, ['farGlow']);
  const final = program(compose, [
    'hdr', 'distantMap', 'distantWeight', 'nearGlow', 'farGlow', 'overheadMap', 'skyTint', 'morph', 'phase', 'loading',
  ]);
  gl.deleteShader(vs);
  // Spend more of the fixed ray budget on vertical detail. Changing player
  // height only updates the projection, never the framebuffer allocations.
  const scene = target(0, 224, 352);
  const bright = target(1, 56, 88);
  const temp = target(2, 56, 88);
  const near = target(3, 56, 88);
  const small = target(4, 18, 30);
  const far = target(5, 18, 30);
  // Precompute the 1D overhead illumination once per frame instead of 25 taps per display pixel.
  const canopy = target(6, 128, 1);
  const distant = target(7, 104, 112);

  gl.useProgram(extract.id);
  gl.uniform1i(extract.uniforms.source, scene.unit);
  gl.uniform1i(extract.uniforms.distantMap, distant.unit);
  gl.useProgram(skyLight.id);
  gl.uniform1i(skyLight.uniforms.farGlow, far.unit);
  gl.useProgram(final.id);
  gl.uniform1i(final.uniforms.hdr, scene.unit);
  gl.uniform1i(final.uniforms.distantMap, distant.unit);
  gl.uniform1i(final.uniforms.nearGlow, near.unit);
  gl.uniform1i(final.uniforms.farGlow, far.unit);
  gl.uniform1i(final.uniforms.overheadMap, canopy.unit);

  function soften(input, scratch, output, radius) {
    destination(scratch);
    gl.uniform1i(glow.uniforms.source, input.unit);
    gl.uniform2f(glow.uniforms.direction, radius, 0);
    draw();
    // The two passes share the same viewport.
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.buffer);
    gl.uniform1i(glow.uniforms.source, scratch.unit);
    gl.uniform2f(glow.uniforms.direction, 0, radius * output.width / output.height);
    draw();
  }

  function setSweep(pass, progress) {
    // Both volume programs and the reflected header must clear their last
    // highlight even if a different program was active when the sweep ended.
    if (progress === pass.sweep) return;
    gl.uniform1f(pass.uniforms.loading, progress);
    pass.sweep = progress;
  }

  const phase = (time, period) => ((time % period) / period) * 2 * Math.PI;
  let previous;
  let lastFullWeights;
  let wasLoading = false;
  let sweepStart = -loadingSweepMs;
  return (now, selected, isPlaying, loading = false, viewport) => {
    const width = viewport?.width ?? gl.drawingBufferWidth;
    const height = viewport?.height ?? gl.drawingBufferHeight;
    // Partially compensate for extra height on tall portrait screens.
    const aspect = height / width;
    const verticalScale = Math.min(1.22, Math.max(0.93, Math.sqrt(aspect / 1.55)));
    const time = motionClock(now, isPlaying);
    const angle = phase(time, 24000);
    const w = wave(now, selected);
    // Only Your Mix and R&B / Soul have a second curtain. Reuse the live
    // blend so interrupted transitions fade it in and out continuously.
    const distantWeight = w[0] + w[9];
    // A new load can start during the quiet gap. Repeats stay on the original
    // five-second clock even when a frame lands past a cycle boundary.
    const interval = wasLoading ? loadingSweepIntervalMs : loadingSweepMs;
    if (loading && now - sweepStart >= interval) {
      const remainder = wasLoading ? (now - sweepStart) % interval : 0;
      sweepStart = now - remainder;
    }
    wasLoading = loading;
    const progress = (now - sweepStart) / loadingSweepMs;
    const sweep = progress < 1 ? progress : 0;
    destination(scene);
    const active = w === resting[0] && previous ? amberField : field;
    gl.useProgram(active.id);
    gl.uniform1f(active.uniforms.timeAngle, angle);
    if (active.verticalScale !== verticalScale) {
      gl.uniform1f(active.uniforms.verticalScale, verticalScale);
      active.verticalScale = verticalScale;
    }
    setSweep(active, sweep);
    if (active === field) {
      if (w !== lastFullWeights) {
        gl.uniform3f(field.uniforms.first, w[0], w[1], w[2]);
        gl.uniform3f(field.uniforms.second, w[3], w[4], w[5]);
        gl.uniform4f(field.uniforms.genres, w[6], w[7], w[8], w[9]);
        gl.uniform3f(field.uniforms.styles, w[10], w[11], w[12]);
        lastFullWeights = w;
      }
      if (w[6] || w[7] || w[10]) {
        gl.uniform3f(field.uniforms.clocks, phase(time, 28000), phase(time, 32000), phase(time, 44000));
      }
    }
    draw();
    if (distantWeight > 0) {
      destination(distant);
      gl.uniform1i(active.uniforms.distant, 1);
      gl.uniform1f(active.uniforms.timeAngle, phase(time + 5300, 24000));
      draw();
      gl.uniform1i(active.uniforms.distant, 0);
    }
    gl.useProgram(extract.id);
    if (w !== previous) gl.uniform1f(extract.uniforms.distantWeight, distantWeight);
    destination(bright);
    draw();
    gl.useProgram(glow.id);
    soften(bright, temp, near, 0.00667);
    soften(near, small, far, 0.0533);
    gl.useProgram(skyLight.id);
    destination(canopy);
    draw();
    gl.useProgram(final.id);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    setSweep(final, sweep);
    if (w !== previous) {
      gl.uniform1f(final.uniforms.distantWeight, distantWeight);
      let red = 0, green = 0, blue = 0;
      for (let i = 0; i < w.length; i++) {
        red += w[i] * sky[i][0];
        green += w[i] * sky[i][1];
        blue += w[i] * sky[i][2];
      }
      gl.uniform3f(final.uniforms.skyTint, red, green, blue);
      gl.uniform1f(final.uniforms.morph, 1 - w[0]);
      previous = w;
    }
    gl.uniform1f(final.uniforms.phase, angle);
    draw();
    gl.endFrameEXP();
  };
}

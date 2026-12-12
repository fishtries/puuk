import { createMotionClock, createRenderer, createWave } from '../aurora/renderer';

test('changes mood continuously, including when a second tap interrupts the transition', () => {
  const wave = createWave(0);
  expect(wave(8000, 1)).toEqual(Array.from({ length: 13 }, (_, i) => Number(i === 0)));
  const halfway = wave(9200, 1);
  expect(halfway[1]).toBeCloseTo(0.5);
  expect(wave(9200, 5)).toEqual(halfway);
  expect(wave(10400, 5)[5]).toBeCloseTo(0.5);
  expect(wave(11600, 5)).toEqual(Array.from({ length: 13 }, (_, i) => Number(i === 5)));
});

test('each genre can transition to every other genre and back to your mix', () => {
  for (let from = 0; from < 13; from++) {
    for (let to = 0; to < 13; to++) {
      const wave = createWave(from);
      expect(wave(100, to)[from]).toBe(1);
      const midway = wave(1300, to);
      expect(midway.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);
      expect(midway[to]).toBeCloseTo(from === to ? 1 : 0.5);
      expect(wave(2500, to)[to]).toBe(1);
    }
  }
});

test('switches preserve blend velocity, including a reversal and a late skip', () => {
  const wave = createWave(2);
  wave(0, 6);
  const delta = 0.1;
  for (const [time, from, to] of [[1200, 6, 2], [1270, 2, 1], [3660, 1, 5]]) {
    const before = wave(time - delta, from);
    const at = wave(time, to);
    const after = wave(time + delta, to);
    for (let i = 0; i < at.length; i++) {
      const incoming = (at[i] - before[i]) * 1000 / delta;
      const outgoing = (after[i] - at[i]) * 1000 / delta;
      expect(Math.abs(outgoing - incoming)).toBeLessThan(0.001);
    }
  }
  expect(wave(6060, 5)[5]).toBe(1);
});

test('a later skip cannot extend the GPU work for an earlier genre', () => {
  const wave = createWave(2);
  wave(0, 6);
  wave(500, 1);
  wave(1000, 5);
  expect(wave(2400, 5)[2]).toBe(0);
  expect(wave(2900, 5)[6]).toBe(0);
  expect(wave(3400, 5)[5]).toBe(1);
});

test('quick skips keep the blend normalized and settle on the most recent track', () => {
  const wave = createWave(0);
  for (let t = 0; t < 12000; t += 32) {
    const w = wave(t, Math.floor(t / 192) % 13);
    expect(Math.min(...w)).toBeGreaterThanOrEqual(-1e-12);
    expect(w.reduce((s, v) => s + v, 0)).toBeCloseTo(1, 10);
  }
  wave(12000, 3);
  expect(wave(14400, 3)[3]).toBe(1);
});

test('idle frames reuse weights without changing the origin of a later transition', () => {
  const wave = createWave(6);
  const rock = wave(0, 6);
  expect(wave(8000, 6)).toBe(rock);
  expect(wave(8100, 10)).toBe(rock);
  const halfway = wave(9300, 10);
  expect(halfway[6]).toBeCloseTo(0.5);
  expect(halfway[10]).toBeCloseTo(0.5);
  const jazz = wave(10500, 10);
  expect(wave(13000, 10)).toBe(jazz);
  expect(jazz[10]).toBe(1);
  expect(rock[6]).toBe(1);
  expect(rock[10]).toBe(0);
});

test('motion eases between idle and playback without jumping or restarting', () => {
  const clock = createMotionClock();
  expect(clock(10000, false)).toBeCloseTo(3500);
  expect(clock(10000, true)).toBeCloseTo(3500);
  const first = clock(10016, true) - 3500;
  expect(first).toBeGreaterThan(16 * 0.35);
  expect(first).toBeLessThan(7);
  const playing = clock(13000, true);
  expect(clock(13016, true) - playing).toBeCloseTo(16, 2);
  expect(clock(13032, false) - playing).toBeGreaterThan(31);
  const idle = clock(16000, false);
  expect(clock(16016, false) - idle).toBeCloseTo(16 * 0.35, 2);
});

test('the motion clock is independent of the display refresh rate', () => {
  const slow = createMotionClock();
  const fast = createMotionClock();
  slow(0, true);
  fast(0, true);
  for (let i = 1; i <= 120; i++) fast(i * 1000 / 120, false);
  expect(fast(1000, false)).toBeCloseTo(slow(1000, false), 6);
});

test('createRenderer sets up all passes including precomputed overhead map and renders frames', () => {
  let nextId = 1;
  const boundUnits = [];
  const deletedShaders = [];
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TRIANGLES: 0x0004,
    drawingBufferWidth: 390,
    drawingBufferHeight: 500,
    createShader: jest.fn(() => nextId++),
    shaderSource: jest.fn(),
    compileShader: jest.fn(),
    getShaderParameter: jest.fn(() => true),
    getShaderInfoLog: jest.fn(() => ''),
    deleteShader: jest.fn((s) => deletedShaders.push(s)),
    createBuffer: jest.fn(() => nextId++),
    bindBuffer: jest.fn(),
    bufferData: jest.fn(),
    createProgram: jest.fn(() => nextId++),
    attachShader: jest.fn(),
    linkProgram: jest.fn(),
    getProgramParameter: jest.fn(() => true),
    getProgramInfoLog: jest.fn(() => ''),
    getAttribLocation: jest.fn(() => 0),
    enableVertexAttribArray: jest.fn(),
    vertexAttribPointer: jest.fn(),
    getUniformLocation: jest.fn((prog, name) => `${prog}:${name}`),
    activeTexture: jest.fn((unit) => boundUnits.push(unit - 0x84c0)),
    createTexture: jest.fn(() => nextId++),
    bindTexture: jest.fn(),
    texImage2D: jest.fn(),
    texParameteri: jest.fn(),
    createFramebuffer: jest.fn(() => nextId++),
    bindFramebuffer: jest.fn(),
    framebufferTexture2D: jest.fn(),
    checkFramebufferStatus: jest.fn(() => 0x8cd5),
    useProgram: jest.fn(),
    viewport: jest.fn(),
    uniform1i: jest.fn(),
    uniform1f: jest.fn(),
    uniform2f: jest.fn(),
    uniform3f: jest.fn(),
    uniform4f: jest.fn(),
    drawArrays: jest.fn(),
    endFrameEXP: jest.fn(),
  };

  const render = createRenderer(gl, 0);
  expect(boundUnits).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(gl.createProgram).toHaveBeenCalledTimes(6);
  expect(deletedShaders).toHaveLength(7);
  expect(gl.uniform1i).toHaveBeenCalledWith(expect.stringContaining(':overheadMap'), 6);

  render(0, 0, false);
  expect(gl.uniform3f).toHaveBeenCalledWith(expect.stringContaining(':first'), 1, 0, 0);
  render(16, 1, true);
  render(32, 1, true);
  // The first track switch must not compile, link, or allocate another program.
  expect(gl.createProgram).toHaveBeenCalledTimes(6);
  expect(deletedShaders).toHaveLength(7); // 6 fragment shaders + 1 shared vertex shader
  expect(gl.endFrameEXP).toHaveBeenCalledTimes(3);
  expect(gl.drawArrays).toHaveBeenCalledTimes(24); // 8 passes per frame
});

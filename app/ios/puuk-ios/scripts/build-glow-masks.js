// Regenerate with node scripts/build-glow-masks.js. The atlas contains alpha
// only, so the same pixels can be tinted with any current track color.
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { PNG } = require('pngjs');

// Keep the curve in sync with utils/boundaryGeometry.js and the SVG filters
// in GlowTrackBoundary. There is one pixel of padding around each tile.
const R = 32;
const arc = (R * Math.PI) / 2;
const yStart = 50;
const yBottom = 82;
const width = 136;
const top = 16;
const height = 84 - top;
const columns = 9;
const spacing = 3;
const samples = 8;
const step = 1 / samples;
const gaussian = (x) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);

const cdf = new Float64Array(12001);
for (let i = 1; i < cdf.length; ++i)
  cdf[i] = cdf[i - 1] + gaussian((i - 0.5) / 1000 - 6) / 1000;
const normal = (x) =>
  cdf[Math.round(Math.max(0, Math.min(12000, 6000 + 1000 * x)))];

// Work in distance from the active edge. Both quarter arcs have the same
// coordinates after mirroring, but the right arc fills toward the edge.
function center(distance) {
  if (distance >= arc) return [R + distance - arc, yBottom];
  return [
    R * (1 - Math.cos(distance / R)),
    yStart + R * Math.sin(distance / R),
  ];
}

function coverage(distance, right, radius, sigma, tint) {
  const nx = width + 2;
  const ny = height + 2;
  const mask = new Float32Array(nx * ny);
  const row = new Float32Array(nx);
  const from = right ? distance : 0;
  const to = right ? width + 5 * sigma : distance;
  const centers = [center(to)];
  for (let d = from; d < to; d += step) centers.push(center(d));

  // Every horizontal cut of the round-capped stroke is one interval.
  // Integrate its Gaussian convolution exactly along x, then sample y.
  for (let y = yStart - radius + step / 2; y < 84; y += step) {
    let lo = Infinity,
      hi = -Infinity;
    for (const [cx, cy] of centers) {
      const chord = radius * radius - (y - cy) ** 2;
      if (chord < 0) continue;
      const span = Math.sqrt(chord);
      lo = Math.min(lo, cx - span);
      hi = Math.max(hi, cx + span);
    }
    if (hi <= 0) continue;
    lo = Math.max(0, lo);
    for (let ix = 0; ix < nx; ++ix) {
      const x = ix - 0.5;
      row[ix] = (normal((hi - x) / sigma) - normal((lo - x) / sigma)) * tint(y);
    }
    for (let iy = 0; iy < ny; ++iy) {
      const weight = (gaussian((top + (iy - 0.5) - y) / sigma) * step) / sigma;
      if (weight < 1e-8) continue;
      for (let ix = 0, pos = iy * nx; ix < nx; ++ix)
        mask[pos++] += weight * row[ix];
    }
  }
  return mask;
}

function gradient(t, stops) {
  const i = stops.findIndex(([offset]) => offset >= t);
  if (i <= 0) return stops[i === 0 ? 0 : stops.length - 1][1];
  const [u, a] = stops[i - 1],
    [v, b] = stops[i];
  return a + ((b - a) * (t - u)) / (v - u);
}

function frame(distance, right) {
  const ambient = coverage(distance, right, 15, 12, (y) =>
    gradient((82 - y) / 82, [
      [0, 0.35],
      [0.25, 0.2],
      [0.5, 0.08],
      [0.75, 0.02],
      [1, 0],
    ]),
  );
  const medium = coverage(distance, right, 7, 5, (y) =>
    gradient((82 - y) / 32, [
      [0, 0.65],
      [0.35, 0.4],
      [0.7, 0.15],
      [1, 0],
    ]),
  );
  return ambient.map((a, i) => a + (1 - a) * medium[i]);
}

function build() {
  const w = width + 2,
    h = height + 2;
  const png = new PNG({ width: columns * w, height: 12 * h });
  png.data.fill(255);
  let tile = 0;
  function add(mask) {
    const x = (tile % columns) * w;
    const y = Math.floor(tile / columns) * h;
    ++tile;
    for (let i = 0; i < w * h; ++i) {
      const pos = (y + Math.floor(i / w)) * png.width + x + (i % w);
      png.data[4 * pos + 3] = Math.min(
        255,
        Math.max(0, Math.round(255 * mask[i])),
      );
    }
  }

  for (const right of [false, true]) {
    const end = right ? 52 : 108;
    const at = (t) => frame(right ? end - t : t, right);
    let base = at(0);
    for (let d = 0; d < end; d += spacing) {
      const next = at(Math.min(d + spacing, end));
      add(base);
      // Source-over with opacity t now gives base + t * (next - base).
      add(base.map((v, i) => (next[i] - v) / (1 - v)));
      base = next;
    }
  }
  if (tile !== 108) throw Error('Unexpected mask count');
  writeFileSync(
    join(__dirname, '../assets/glow-masks.png'),
    PNG.sync.write(png, { colorType: 4, deflateLevel: 9 }),
  );
}

build();

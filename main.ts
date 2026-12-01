// Entry for "Cutest Cat Picture Showdown": a cream kitten wedged into a too-small
// cardboard box, chin on the rim, one paw hooked over the edge, warm window light.
// Node only: shapes rasterised from signed distance fields, PNG encoded by hand.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const W = 1024;
const H = 1024;
type RGB = [number, number, number];
type SDF = (x: number, y: number) => number;

const clamp = (v: number, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const mixC = (a: RGB, b: RGB, t: number): RGB => [
  mix(a[0], b[0], t),
  mix(a[1], b[1], t),
  mix(a[2], b[2], t),
];

const buf = new Float32Array(W * H * 3);
const put = (i: number, c: RGB, a: number) => {
  buf[i] = mix(buf[i], c[0], a);
  buf[i + 1] = mix(buf[i + 1], c[1], a);
  buf[i + 2] = mix(buf[i + 2], c[2], a);
};

type Box = [number, number, number, number];
const FULL: Box = [0, 0, W, H];

// compositing helper: analytical 1px coverage, optional clip and global alpha
function paint(
  sdf: SDF,
  color: (x: number, y: number) => RGB,
  box: Box = FULL,
  clip?: SDF,
  alpha = 1,
) {
  const x0 = Math.max(0, box[0] | 0);
  const y0 = Math.max(0, box[1] | 0);
  const x1 = Math.min(W, box[2] | 0);
  const y1 = Math.min(H, box[3] | 0);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let a = (0.5 - sdf(px, py)) * alpha;
      if (a <= 0) continue;
      if (a > 1) a = 1;
      if (clip) {
        const ca = 0.5 - clip(px, py);
        if (ca <= 0) continue;
        if (ca < a) a = ca;
      }
      put((y * W + x) * 3, color(px, py), a);
    }
  }
}

// soft radial falloff, for bokeh, blush and shadows
function glow(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: RGB,
  alpha: number,
  power = 2,
) {
  const x0 = Math.max(0, Math.floor(cx - rx));
  const x1 = Math.min(W, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const y1 = Math.min(H, Math.ceil(cy + ry));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const dx = (x + 0.5 - cx) / rx;
      const dy = (y + 0.5 - cy) / ry;
      const dd = Math.sqrt(dx * dx + dy * dy);
      if (dd >= 1) continue;
      put((y * W + x) * 3, color, alpha * Math.pow(1 - dd, power));
    }
  }
}

// ---------------- distance fields ----------------
const sdEllipse = (cx: number, cy: number, rx: number, ry: number): SDF => (
  x,
  y,
) => {
  const ux = (x - cx) / rx;
  const uy = (y - cy) / ry;
  const k0 = Math.sqrt(ux * ux + uy * uy);
  const k1 = Math.sqrt(
    (ux * ux) / (rx * rx) + (uy * uy) / (ry * ry),
  );
  if (k1 < 1e-9) return -Math.min(rx, ry);
  return (k0 * (k0 - 1)) / k1;
};

const sdCircle = (cx: number, cy: number, r: number): SDF => (x, y) =>
  Math.hypot(x - cx, y - cy) - r;

const sdRoundRect = (
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  r: number,
): SDF => (x, y) => {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
};

const sdPolyline = (pts: number[], r: number): SDF => {
  const segs: Array<[number, number, number, number]> = [];
  for (let i = 0; i + 3 < pts.length; i += 2) {
    segs.push([pts[i], pts[i + 1], pts[i + 2], pts[i + 3]]);
  }
  return (x, y) => {
    let best = Infinity;
    for (const [ax, ay, bx, by] of segs) {
      const pax = x - ax;
      const pay = y - ay;
      const bax = bx - ax;
      const bay = by - ay;
      const len2 = bax * bax + bay * bay || 1e-9;
      const h = clamp((pax * bax + pay * bay) / len2);
      const d = Math.hypot(pax - bax * h, pay - bay * h);
      if (d < best) best = d;
    }
    return best - r;
  };
};

const quadPoints = (
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  n = 18,
): number[] => {
  const out: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push(u * u * ax + 2 * u * t * bx + t * t * cx);
    out.push(u * u * ay + 2 * u * t * by + t * t * cy);
  }
  return out;
};

const sdUnion = (...fns: SDF[]): SDF => (x, y) => {
  let d = Infinity;
  for (const f of fns) {
    const v = f(x, y);
    if (v < d) d = v;
  }
  return d;
};

const sdRing = (outer: SDF, inner: SDF): SDF => (x, y) =>
  Math.max(outer(x, y), -inner(x, y));

// ---------------- backdrop ----------------
for (let y = 0; y < H; y++) {
  const t = y / H;
  for (let x = 0; x < W; x++) {
    const dx = (x - 260) / 820;
    const dy = (y - 120) / 820;
    const sun = Math.exp(-(dx * dx + dy * dy) * 2.6);
    let c = mixC([90, 150, 146], [196, 226, 214], 0.3 + t * 0.7);
    c = mixC(c, [255, 232, 188], sun * 0.34);
    const i = (y * W + x) * 3;
    buf[i] = c[0];
    buf[i + 1] = c[1];
    buf[i + 2] = c[2];
  }
}

// a soft band of window light crossing the backdrop
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const u = (x + y * 0.62 - 110) / 290;
    const band = Math.exp(-u * u * 2.6) * 0.11;
    if (band > 0.002) put((y * W + x) * 3, [255, 246, 216], band);
  }
}

// bokeh highlights
const bokeh: Array<[number, number, number, number]> = [
  [180, 208, 86, 0.30], [320, 126, 50, 0.26], [104, 350, 62, 0.22],
  [424, 236, 32, 0.20], [762, 166, 94, 0.26], [886, 292, 58, 0.22],
  [678, 94, 42, 0.20], [560, 300, 26, 0.16], [944, 432, 36, 0.18],
  [70, 118, 38, 0.18], [828, 94, 24, 0.16], [236, 470, 32, 0.14],
];
for (const [bx, by, br, ba] of bokeh) {
  glow(bx, by, br, br, [255, 244, 214], ba, 2.2);
  glow(bx, by, br * 0.6, br * 0.6, [255, 252, 236], ba * 0.55, 2.6);
}


// ---------------- ground ----------------
glow(512, 928, 300, 46, [34, 58, 52], 0.30, 1.5);
glow(512, 906, 240, 24, [38, 60, 54], 0.20, 1.4);

// ---------------- box opening + far rim ----------------
paint(
  sdEllipse(512, 606, 206, 40),
  (x, y) => {
    const t = clamp((y - 566) / 78);
    return mixC([58, 37, 20], [104, 70, 38], t * 0.85);
  },
  [300, 558, 724, 650],
);

const rimOuter = sdEllipse(512, 612, 224, 53);
const rimInner = sdEllipse(512, 610, 206, 35);
const rimRing = sdRing(rimOuter, rimInner);
const rimShade = (x: number, y: number): RGB => {
  const t = clamp((y - 558) / 110);
  return mixC([246, 216, 172], [196, 143, 88], t);
};
// far half of the rim belongs behind the cat
paint(rimRing, rimShade, [280, 552, 744, 614], (x, y) => y - 613);
// tell-tale glint along the back edge of the cardboard
paint(rimRing, () => [255, 236, 200], [286, 556, 738, 580], (x, y) =>
  Math.abs(y - 562) - 3, 0.5);

// ---------------- cat body ----------------
const cream: RGB = [255, 245, 227];
const lightDir: RGB = [-0.52, -0.66, 0.54];
const ln = Math.hypot(lightDir[0], lightDir[1], lightDir[2]);
const L: RGB = [lightDir[0] / ln, lightDir[1] / ln, lightDir[2] / ln];

function sphereShade(
  x: number,
  y: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  lit: RGB,
  shade: RGB,
): RGB {
  const nx = (x - cx) / rx;
  const ny = (y - cy) / ry;
  const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
  const diff = clamp(nx * L[0] + ny * L[1] + nz * L[2]);
  return mixC(shade, lit, 0.28 + 0.72 * diff);
}

const bodySdf = sdUnion(
  sdEllipse(506, 636, 184, 120),
  sdCircle(370, 610, 90),
  sdCircle(644, 610, 90),
);
paint(
  bodySdf,
  (x, y) => sphereShade(x, y, 506, 618, 198, 148, [246, 231, 208], [150, 112, 80]),
  [300, 518, 722, 700],
);
paint(
  sdEllipse(500, 606, 94, 50),
  (x, y) => sphereShade(x, y, 500, 602, 98, 58, cream, [226, 197, 166]),
  [394, 548, 606, 660],
);

// ---------------- head (tilted a touch to one side) ----------------
const HCX = 500;
const HCY = 452;
const TILT = -0.075;
const hc = Math.cos(-TILT);
const hs = Math.sin(-TILT);
const toHead = (x: number, y: number): [number, number] => {
  const dx = x - HCX;
  const dy = y - HCY;
  return [HCX + dx * hc - dy * hs, HCY + dx * hs + dy * hc];
};
const inHead = (f: SDF): SDF => (x, y) => {
  const h = toHead(x, y);
  return f(h[0], h[1]);
};

const headSdf = sdUnion(
  sdEllipse(500, 452, 176, 166),
  sdCircle(352, 506, 76),
  sdCircle(648, 506, 76),
  sdCircle(436, 300, 48),
  sdCircle(500, 290, 38),
  sdCircle(564, 302, 46),
  sdEllipse(430, 584, 48, 32),
  sdEllipse(500, 598, 54, 36),
  sdEllipse(570, 584, 48, 32),
);
const headClip = inHead(headSdf);

// ears behind the head, so the head covers their roots
const ear = (cx: number, cy: number, rot: number) => {
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const rimBase = sdEllipse(0, 0, 74, 106);
  const padBase = sdEllipse(0, 0, 58, 88);
  const pinkBase = sdEllipse(0, 6, 40, 64);
  const wrap = (f: SDF, ox = 0, oy = 0): SDF => (x, y) => {
    const dx = x - cx + ox;
    const dy = y - cy + oy;
    return f(dx * c + dy * s, -dx * s + dy * c);
  };
  paint(inHead(wrap(rimBase)), (x, y) => {
    const t = clamp((x - (cx - 80)) / 160);
    return mixC([212, 143, 88], [176, 110, 66], t);
  }, [cx - 100, cy - 130, cx + 100, cy + 130]);
  paint(inHead(wrap(padBase)), (x, y) => {
    const t = clamp((y - (cy - 90)) / 180);
    return mixC([248, 194, 150], [226, 160, 116], t);
  }, [cx - 90, cy - 118, cx + 90, cy + 118]);
  paint(inHead(wrap(pinkBase)), (x, y) => {
    const t = clamp((y - (cy - 56)) / 130);
    return mixC([250, 190, 184], [218, 134, 136], t);
  }, [cx - 70, cy - 88, cx + 70, cy + 92]);
};
ear(380, 306, -0.34);
ear(620, 306, 0.34);

// head volume
paint(
  headClip,
  (x, y) => {
    const h = toHead(x, y);
    const c = sphereShade(h[0], h[1], 500, 446, 190, 180, [255, 248, 234], [198, 158, 122]);
    // bounce light from the mint backdrop on the shadow side
    const bounce = clamp((h[0] - 560) / 150) * clamp((h[1] - 380) / 240) * 0.12;
    return mixC(c, [206, 226, 214], bounce);
  },
  [300, 250, 706, 660],
);

// tabby stripes on the crown and cheeks
const stripe: RGB = [214, 152, 94];
const stripes: SDF[] = [
  sdPolyline(quadPoints(500, 296, 500, 330, 500, 356), 7),
  sdPolyline(quadPoints(458, 306, 470, 338, 476, 366), 7),
  sdPolyline(quadPoints(542, 306, 530, 338, 524, 366), 7),
  sdPolyline(quadPoints(404, 372, 392, 392, 384, 414), 5),
  sdPolyline(quadPoints(596, 372, 608, 392, 616, 414), 5),
];
for (const s of stripes) {
  paint(inHead(s), (_x, y) => mixC(stripe, [196, 132, 80], clamp((y - 300) / 160)),
    [330, 270, 680, 450], headClip, 0.42);
}

// blush
glow(384, 540, 54, 34, [242, 149, 142], 0.30, 1.8);
glow(618, 540, 54, 34, [242, 149, 142], 0.30, 1.8);

// muzzle
paint(inHead(sdEllipse(458, 548, 40, 32)), (x, y) =>
  sphereShade(x, y, 458, 546, 44, 36, [255, 250, 240], [232, 205, 176]),
  [410, 508, 506, 596]);
paint(inHead(sdEllipse(542, 548, 40, 32)), (x, y) =>
  sphereShade(x, y, 542, 546, 44, 36, [255, 250, 240], [232, 205, 176]),
  [494, 508, 590, 596]);

// eyes
type EyeSpec = [number, number];
const eyes: EyeSpec[] = [[424, 458], [576, 458]];
for (const [ex, ey] of eyes) {
  // socket shadow
  paint(inHead(sdEllipse(ex, ey, 53, 57)), () => [196, 154, 122],
    [ex - 60, ey - 66, ex + 60, ey + 70], headClip, 0.7);
  // iris
  paint(inHead(sdEllipse(ex, ey, 47, 52)), (x, y) => {
    const t = clamp((ey + 50 - y) / 100);
    return mixC([214, 152, 74], [126, 76, 32], t);
  }, [ex - 54, ey - 58, ex + 54, ey + 58], headClip);
  // pupil, tall and round
  paint(inHead(sdEllipse(ex, ey + 2, 28, 39)), () => [30, 18, 12],
    [ex - 32, ey - 42, ex + 32, ey + 46], headClip);
  // catchlights
  glow(ex - 15, ey - 17, 16, 16, [255, 255, 250], 0.95, 2.6);
  glow(ex - 15, ey - 17, 7, 7, [255, 255, 255], 1, 3.2);
  glow(ex + 14, ey + 16, 9, 9, [255, 246, 224], 0.65, 2.4);
}
// eyelid lines
paint(inHead(sdPolyline(quadPoints(378, 424, 424, 404, 468, 420), 3.4)),
  () => [126, 86, 54], [366, 396, 480, 444], headClip, 0.55);
paint(inHead(sdPolyline(quadPoints(532, 420, 576, 404, 622, 424), 3.4)),
  () => [126, 86, 54], [520, 396, 634, 444], headClip, 0.55);

// nose
const noseSdf = sdUnion(
  sdCircle(491, 529, 10),
  sdCircle(509, 529, 10),
  sdEllipse(500, 538, 16, 11),
);
paint(inHead(noseSdf), (x, y) => {
  const t = clamp((y - 520) / 26);
  return mixC([248, 176, 172], [216, 122, 126], t);
}, [480, 514, 520, 554]);
glow(496, 524, 7, 5, [255, 240, 236], 0.7, 2.2);

// mouth: two soft arcs
paint(inHead(sdPolyline(quadPoints(500, 548, 488, 566, 471, 561), 2.6)),
  () => [116, 74, 52], [458, 540, 506, 574], headClip);
paint(inHead(sdPolyline(quadPoints(500, 548, 512, 566, 529, 561), 2.6)),
  () => [116, 74, 52], [494, 540, 542, 574], headClip);

// tiny tongue peeking out: the small story of a very pleased cat
paint(inHead(sdEllipse(503, 570, 15, 13)), (x, y) => {
  const t = clamp((y - 558) / 26);
  return mixC([248, 162, 166], [212, 112, 124], t);
}, [486, 554, 522, 586], headClip);
paint(inHead(sdPolyline(quadPoints(503, 558, 503, 576, 503, 580), 5.5)),
  () => [226, 136, 142], [492, 556, 514, 584], headClip, 0.35);

// whisker dots
for (const [wx, wy] of [[468, 542], [480, 556], [458, 556], [532, 542], [520, 556], [542, 556]]) {
  glow(wx, wy, 3.2, 3.2, [150, 112, 82], 0.5, 1.6);
}

// whiskers
const whisker: RGB = [255, 252, 242];
const whiskers: number[][] = [
  [452, 540, 372, 524, 296, 520],
  [452, 552, 366, 556, 288, 566],
  [458, 562, 380, 584, 312, 606],
  [548, 540, 628, 524, 704, 520],
  [548, 552, 634, 556, 712, 566],
  [542, 562, 620, 584, 688, 606],
];
for (const w of whiskers) {
  const box: Box = [Math.min(w[0], w[4]) - 40, Math.min(w[1], w[3], w[5]) - 30,
    Math.max(w[0], w[4]) + 40, Math.max(w[1], w[3], w[5]) + 30];
  const curve = quadPoints(w[0], w[1], w[2], w[3], w[4], w[5]);
  paint(inHead(sdPolyline(curve, 2.8)), () => [150, 116, 88], box, undefined, 0.5);
  paint(inHead(sdPolyline(curve, 1.9)), () => whisker, box);
}

// rim light along the far edge of the head and ear
const rimSpot = (x: number, y: number, r: number, a: number) =>
  glow(x, y, r, r, [255, 240, 214], a, 2.1);
rimSpot(560, 292, 34, 0.16);
rimSpot(636, 344, 36, 0.15);
rimSpot(672, 420, 38, 0.14);
rimSpot(662, 500, 40, 0.13);
rimSpot(636, 566, 42, 0.12);
rimSpot(664, 250, 30, 0.12);
rimSpot(680, 316, 26, 0.10);

// ---------------- box front ----------------
// front panel of the box
paint(
  sdRoundRect(512, 760, 224, 148, 22),
  (x, y) => {
    const t = clamp((y - 612) / 296);
    let c = mixC([228, 182, 124], [172, 118, 66], t);
    const side = clamp((x - 220) / 120, 0, 1);
    c = mixC(c, [244, 206, 154], (1 - side) * 0.35);
    const flutes = Math.sin(x * 0.16) * 0.5 + 0.5;
    return mixC(c, [150, 100, 54], flutes * 0.05);
  },
  [280, 608, 744, 908],
);
// near half of the rim, in front of the cat
paint(rimRing, rimShade, [280, 612, 744, 670], (x, y) => 612.5 - y);
// rim inner lip shadow
paint(sdEllipse(512, 614, 208, 37), () => [126, 82, 44],
  [296, 610, 728, 652], (x, y) => 618 - y, 0.35);
// soft contact shadow where the box meets the floor
glow(512, 898, 224, 20, [96, 62, 34], 0.30, 1.6);

// ---------------- paw over the rim ----------------
const pawX = 626;
const pawY = 596;
glow(pawX + 6, pawY + 26, 66, 18, [150, 100, 58], 0.45, 1.6);
paint(
  sdUnion(sdEllipse(pawX, pawY, 58, 45), sdEllipse(pawX - 6, pawY + 24, 60, 30)),
  (x, y) => sphereShade(x, y, pawX - 8, pawY - 10, 70, 60, [255, 248, 234], [210, 172, 138]),
  [pawX - 74, pawY - 54, pawX + 74, pawY + 58],
);
for (const tx of [pawX - 20, pawX + 10]) {
  paint(sdPolyline([tx, pawY + 2, tx + 4, pawY + 30], 2.8), () => [196, 158, 124],
    [tx - 10, pawY - 6, tx + 16, pawY + 38], undefined, 0.7);
}

// ---------------- grade ----------------
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    const dx = (x - 300) / 780;
    const dy = (y - 190) / 780;
    const key = Math.exp(-(dx * dx + dy * dy) * 1.6);
    const vx = (x - 512) / 720;
    const vy = (y - 500) / 720;
    const vig = 1 - 0.16 * clamp(vx * vx + vy * vy);
    for (let c = 0; c < 3; c++) {
      let v = buf[i + c];
      v = (v - 128) * 1.05 + 128;
      v = v * vig + key * (c === 0 ? 14 : c === 1 ? 8 : 0);
      buf[i + c] = clamp(v, 0, 255);
    }
  }
}

// ---------------- PNG ----------------
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
const crc32 = (data: Buffer): number => {
  let c = 0xffffffff;
  for (const b of data) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

const raw = Buffer.alloc(H * (1 + W * 3));
for (let y = 0; y < H; y++) {
  const row = y * (1 + W * 3);
  raw[row] = 0;
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    const o = row + 1 + x * 3;
    raw[o] = Math.round(buf[i]);
    raw[o + 1] = Math.round(buf[i + 1]);
    raw[o + 2] = Math.round(buf[i + 2]);
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 2; // truecolour RGB
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "entry.png"), png);
console.log(`wrote ${join(outDir, "entry.png")} (${png.length} bytes)`);

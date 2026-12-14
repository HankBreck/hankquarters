/**
 * Draws the app icon (a macOS-style squircle with an H) and writes assets/icon.icns.
 * Run once when the design changes: bun shell/make-icon.ts
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function png(size: number, rgba: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

const inRect = (x: number, y: number, x0: number, y0: number, x1: number, y1: number) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

/** Colour of one sample point in unit coordinates, or undefined outside the icon. */
function sample(x: number, y: number): [number, number, number] | undefined {
  const nx = Math.abs(x - 0.5) / 0.41;
  const ny = Math.abs(y - 0.5) / 0.41;
  if (nx ** 5 + ny ** 5 > 1) return undefined;
  const glyph =
    inRect(x, y, 0.33, 0.3, 0.42, 0.7) || inRect(x, y, 0.58, 0.3, 0.67, 0.7) || inRect(x, y, 0.33, 0.465, 0.67, 0.535);
  if (glyph) return [255, 255, 255];
  const t = y;
  return [Math.round(52 - 24 * t), Math.round(120 - 60 * t), Math.round(246 - 80 * t)];
}

function render(size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const ss = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          if (!c) continue;
          r += c[0]; g += c[1]; b += c[2]; a++;
        }
      }
      const i = (py * size + px) * 4;
      if (a) out.set([r / a, g / a, b / a, (a / (ss * ss)) * 255], i);
    }
  }
  return out;
}

const assets = join(import.meta.dir, "assets");
const iconset = join(assets, "icon.iconset");
rmSync(iconset, { recursive: true, force: true });
mkdirSync(iconset, { recursive: true });
for (const base of [16, 32, 128, 256, 512]) {
  writeFileSync(join(iconset, `icon_${base}x${base}.png`), png(base, render(base)));
  writeFileSync(join(iconset, `icon_${base}x${base}@2x.png`), png(base * 2, render(base * 2)));
}
const result = Bun.spawnSync(["iconutil", "-c", "icns", iconset, "-o", join(assets, "icon.icns")]);
if (result.exitCode !== 0) throw new Error(result.stderr.toString());
rmSync(iconset, { recursive: true, force: true });
console.log("wrote shell/assets/icon.icns");

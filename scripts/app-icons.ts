// Draws the PNG icons of the web app and the iOS app from the one brand image.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const root = resolve(import.meta.dir, "..");
export const iconSource = join(root, "apps/client/assets/brand/app-icon-macos.png");
/** The brand image is a rounded square inside the margin that macOS expects. */
const MARGIN = 100;
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface Bitmap {
  size: number;
  /** RGBA, four bytes per pixel. */
  data: Uint8Array;
}

/** Reads an 8-bit RGB or RGBA image without interlacing, which is all that this repository's icons use. */
export function decodePng(file: Uint8Array): Bitmap {
  const bytes = Buffer.from(file);
  if (!bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error("Expected a PNG file.");
  const compressed: Buffer[] = [];
  let header: Buffer | undefined;
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") header = body;
    if (type === "IDAT") compressed.push(body);
    at += length + 12;
  }
  const size = header?.readUInt32BE(0) ?? 0;
  const channels = header?.[9] === 6 ? 4 : header?.[9] === 2 ? 3 : 0;
  if (!header || !size || size !== header.readUInt32BE(4) || header[8] !== 8 || !channels || header[12] !== 0) {
    throw new Error("Expected a square 8-bit RGB or RGBA image without interlacing.");
  }
  const raw = inflateSync(Buffer.concat(compressed));
  const stride = size * channels;
  const lines = new Uint8Array(stride * size);
  for (let y = 0; y < size; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= channels ? lines[at - channels]! : 0;
      const up = y ? lines[at - stride]! : 0;
      const corner = y && x >= channels ? lines[at - stride - channels]! : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - corner;
        const [a, b, c] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - corner)];
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      lines[at] = raw[y * (stride + 1) + 1 + x]! + predicted;
    }
  }
  const data = new Uint8Array(size * size * 4).fill(255);
  for (let pixel = 0; pixel < size * size; pixel++) {
    data.set(lines.subarray(pixel * channels, (pixel + 1) * channels), pixel * 4);
  }
  return { size, data };
}

/** Writes RGBA, or RGB when `opaque`: the App Store refuses an app icon with an alpha channel. */
export function encodePng({ size, data }: Bitmap, opaque: boolean): Buffer {
  const channels = opaque ? 3 : 4;
  const raw = Buffer.alloc(size * (size * channels + 1));
  for (let y = 0, at = 0; y < size; y++) {
    raw[at++] = 0;
    for (let x = 0; x < size; x++) {
      for (let channel = 0; channel < channels; channel++) raw[at++] = data[(y * size + x) * 4 + channel]!;
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, opaque ? 2 : 6, 0, 0, 0], 8);
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

function crop({ size, data }: Bitmap, margin: number): Bitmap {
  const inner = size - 2 * margin;
  const out = new Uint8Array(inner * inner * 4);
  for (let y = 0; y < inner; y++) {
    const from = ((y + margin) * size + margin) * 4;
    out.set(data.subarray(from, from + inner * 4), y * inner * 4);
  }
  return { size: inner, data: out };
}

/** Fills the rounded corners with the background of their row, so that the system can cut its own shape. */
function fillCorners({ size, data }: Bitmap): Bitmap {
  const out = data.slice();
  for (let y = 0; y < size; y++) {
    let background = y * size * 4;
    while (data[background + 3] !== 255) background += 4;
    for (let x = 0; x < size; x++) {
      const at = (y * size + x) * 4;
      const alpha = data[at + 3]! / 255;
      for (let channel = 0; channel < 3; channel++) {
        out[at + channel] = Math.round(data[at + channel]! * alpha + data[background + channel]! * (1 - alpha));
      }
      out[at + 3] = 255;
    }
  }
  return { size, data: out };
}

/** The flag alone, in white on nothing. */
function silhouette(bitmap: Bitmap): Bitmap {
  const { size, data } = fillCorners(bitmap);
  const out = new Uint8Array(data.length).fill(255);
  for (let at = 0; at < data.length; at += 4) {
    // The background is nearly black, and both colors of the flag have a lot of red.
    out[at + 3] = Math.max(0, Math.min(255, (data[at]! - 60) * 2));
  }
  return { size, data: out };
}

/** Averages the source area under every pixel, or interpolates when the result is larger. */
export function resize({ size: from, data }: Bitmap, size: number): Bitmap {
  const scale = from / size;
  const weights = Array.from({ length: size }, (_, index) => {
    const found: [number, number][] = [];
    if (scale > 1) {
      const [start, end] = [index * scale, (index + 1) * scale];
      for (let at = Math.floor(start); at < Math.min(from, Math.ceil(end - 1e-9)); at++) {
        found.push([at, (Math.min(end, at + 1) - Math.max(start, at)) / scale]);
      }
    } else {
      const center = Math.max(0, Math.min(from - 1, (index + 0.5) * scale - 0.5));
      const at = Math.min(from - 2, Math.floor(center));
      found.push([at, 1 - (center - at)], [at + 1, center - at]);
    }
    return found;
  });
  // Colors are weighted by their opacity, so that a transparent edge does not darken.
  const premultiplied = new Float64Array(data.length);
  for (let at = 0; at < data.length; at += 4) {
    const alpha = data[at + 3]! / 255;
    for (let channel = 0; channel < 3; channel++) premultiplied[at + channel] = data[at + channel]! * alpha;
    premultiplied[at + 3] = data[at + 3]!;
  }
  const rows = new Float64Array(size * from * 4);
  for (let y = 0; y < from; y++) {
    for (let x = 0; x < size; x++) {
      for (const [at, weight] of weights[x]!) {
        for (let channel = 0; channel < 4; channel++) rows[(y * size + x) * 4 + channel]! += premultiplied[(y * from + at) * 4 + channel]! * weight;
      }
    }
  }
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pixel = [0, 0, 0, 0];
      for (const [at, weight] of weights[y]!) {
        for (let channel = 0; channel < 4; channel++) pixel[channel]! += rows[(at * size + x) * 4 + channel]! * weight;
      }
      const alpha = pixel[3]! / 255;
      const at = (y * size + x) * 4;
      for (let channel = 0; channel < 3; channel++) out[at + channel] = alpha ? Math.round(pixel[channel]! / alpha) : 0;
      out[at + 3] = Math.round(pixel[3]!);
    }
  }
  return { size, data: out };
}

/** The web app's icons, by their path in `apps/web/public/icons`. */
export function webIcons(): Record<string, Buffer> {
  const rounded = crop(decodePng(readFileSync(iconSource)), MARGIN);
  const full = fillCorners(rounded);
  return {
    "icon-192.png": encodePng(resize(rounded, 192), false),
    "icon-512.png": encodePng(resize(rounded, 512), false),
    // The flag stays inside the circle of 80% that every launcher shows.
    "icon-maskable-192.png": encodePng(resize(full, 192), true),
    "icon-maskable-512.png": encodePng(resize(full, 512), true),
    "apple-touch-icon.png": encodePng(resize(full, 180), true),
    "badge-96.png": encodePng(resize(silhouette(crop(rounded, 170)), 96), false),
  };
}

/** Writes the iOS icon set. Xcode makes every smaller size from the one large image. */
export function writeIosIconSet(catalog: string): void {
  const set = join(catalog, "AppIcon.appiconset");
  mkdirSync(set, { recursive: true });
  const full = fillCorners(crop(decodePng(readFileSync(iconSource)), MARGIN));
  writeFileSync(join(set, "icon-1024.png"), encodePng(resize(full, 1024), true));
  const info = { author: "xcode", version: 1 };
  writeFileSync(join(set, "Contents.json"), JSON.stringify({
    images: [{ filename: "icon-1024.png", idiom: "universal", platform: "ios", size: "1024x1024" }], info,
  }, null, 2));
  writeFileSync(join(catalog, "Contents.json"), JSON.stringify({ info }, null, 2));
}

if (import.meta.main) {
  const [target, output] = process.argv.slice(2);
  if (target === "web" && output === undefined) {
    const directory = join(root, "apps/web/public/icons");
    for (const [name, file] of Object.entries(webIcons())) {
      mkdirSync(dirname(join(directory, name)), { recursive: true });
      writeFileSync(join(directory, name), file);
    }
  } else if (target === "ios" && output) {
    writeIosIconSet(resolve(output));
  } else {
    throw new Error("Usage: bun scripts/app-icons.ts web | ios <Assets.xcassets>");
  }
}

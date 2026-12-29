const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export interface FileChecksums {
  size: number;
  crc32: string;
  sha1: string;
}

export class Checksum {
  private crc = 0xffffffff;
  private readonly h = new Uint32Array([
    0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
  ]);
  private readonly w = new Uint32Array(80);
  private readonly buffer = new Uint8Array(64);
  private used = 0;
  private length = 0;

  private block(data: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      w[i] = (data[p]! << 24) | (data[p + 1]! << 16) | (data[p + 2]! << 8) | data[p + 3]!;
    }
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = (x << 1) | (x >>> 31);
    }
    const h = this.h;
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = t;
    }
    h[0] = h[0]! + a;
    h[1] = h[1]! + b;
    h[2] = h[2]! + c;
    h[3] = h[3]! + d;
    h[4] = h[4]! + e;
  }

  update(data: Uint8Array): void {
    this.length += data.length;
    let crc = this.crc;
    for (let i = 0; i < data.length; i++) {
      crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
    }
    this.crc = crc >>> 0;

    let offset = 0;
    if (this.used > 0) {
      const take = Math.min(64 - this.used, data.length);
      this.buffer.set(data.subarray(0, take), this.used);
      this.used += take;
      offset += take;
      if (this.used < 64) return;
      this.block(this.buffer, 0);
      this.used = 0;
    }
    while (offset + 64 <= data.length) {
      this.block(data, offset);
      offset += 64;
    }
    if (offset < data.length) {
      this.buffer.set(data.subarray(offset));
      this.used = data.length - offset;
    }
  }

  digest(): FileChecksums {
    const size = this.length;
    const padding = new Uint8Array(this.used < 56 ? 64 - this.used : 128 - this.used);
    padding[0] = 0x80;
    const view = new DataView(padding.buffer);
    const bits = size * 8;
    view.setUint32(padding.length - 8, Math.floor(bits / 0x100000000));
    view.setUint32(padding.length - 4, bits >>> 0);
    const crc = this.crc;
    this.update(padding);
    return {
      size,
      crc32: ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0"),
      sha1: Array.from(this.h, (value) => value.toString(16).padStart(8, "0")).join(""),
    };
  }
}

export function checksumMismatches(
  actual: FileChecksums,
  expected: { size: number; crc32: string | null; sha1: string | null },
): string[] {
  const mismatches: string[] = [];
  if (!expected.crc32 && !expected.sha1) mismatches.push("缺少校验信息");
  if (actual.size !== expected.size) mismatches.push("文件大小");
  if (expected.crc32 && actual.crc32.toLowerCase() !== expected.crc32.toLowerCase()) {
    mismatches.push("CRC32");
  }
  if (expected.sha1 && actual.sha1.toLowerCase() !== expected.sha1.toLowerCase()) {
    mismatches.push("SHA-1");
  }
  return mismatches;
}

export function safeFileName(name: string): string {
  let value = name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_").replace(/[. ]+$/g, "").trim();
  if (!value || value === "." || value === "..") value = "download.bin";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) value = `_${value}`;
  if (value.toLowerCase().startsWith(".emucapsule-")) value = `_${value}`;
  const encoder = new TextEncoder();
  if (encoder.encode(value).length > 180) {
    const dot = value.lastIndexOf(".");
    const ext = dot > 0 && value.length - dot <= 16 ? value.slice(dot) : "";
    let base = Array.from(ext ? value.slice(0, dot) : value);
    while (base.length && encoder.encode(base.join("") + ext).length > 180) {
      base = base.slice(0, -1);
    }
    value = base.join("") + ext;
  }
  return value;
}

export function numberedFileName(name: string, index: number): string {
  if (index === 0) return name;
  const dot = name.lastIndexOf(".");
  return dot > 0
    ? `${name.slice(0, dot)} (${index})${name.slice(dot)}`
    : `${name} (${index})`;
}

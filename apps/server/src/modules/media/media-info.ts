export interface MediaInfo {
  contentType: string;
  inline: boolean;
  width: number | null;
  height: number | null;
  extension: string;
}

export function inspectMedia(buffer: Buffer): MediaInfo {
  const result = (
    contentType: string,
    extension: string,
    width: number | null = null,
    height: number | null = null,
  ): MediaInfo => ({ contentType, extension, inline: true, width, height });

  if (
    buffer.length >= 24 &&
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return result("image/png", "png", buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  }
  if (buffer.length >= 10) {
    const sig = buffer.toString("ascii", 0, 6);
    if (sig === "GIF87a" || sig === "GIF89a") {
      return result("image/gif", "gif", buffer.readUInt16LE(6), buffer.readUInt16LE(8));
    }
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    let offset = 2;
    while (offset + 3 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1]!;
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc &&
        offset + 8 < buffer.length
      ) {
        return result(
          "image/jpeg",
          "jpg",
          buffer.readUInt16BE(offset + 7),
          buffer.readUInt16BE(offset + 5),
        );
      }
      offset += 2 + length;
    }
    return result("image/jpeg", "jpg");
  }
  if (
    buffer.length >= 30 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return result(
        "image/webp",
        "webp",
        1 + buffer.readUIntLE(24, 3),
        1 + buffer.readUIntLE(27, 3),
      );
    }
    if (chunk === "VP8L" && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return result(
        "image/webp",
        "webp",
        1 + (bits & 0x3fff),
        1 + ((bits >>> 14) & 0x3fff),
      );
    }
    if (chunk === "VP8 ") {
      return result(
        "image/webp",
        "webp",
        buffer.readUInt16LE(26) & 0x3fff,
        buffer.readUInt16LE(28) & 0x3fff,
      );
    }
    return result("image/webp", "webp");
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp") {
    const brand = buffer.toString("ascii", 8, 12);
    if (brand === "avif" || brand === "avis") return result("image/avif", "avif");
    if (brand === "qt  ") return result("video/quicktime", "mov");
    return result("video/mp4", "mp4");
  }
  if (
    buffer.length >= 4 &&
    buffer.readUInt32BE(0) === 0x1a45dfa3
  ) {
    return result("video/webm", "webm");
  }
  if (buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "%PDF-") {
    return result("application/pdf", "pdf");
  }
  return {
    contentType: "application/octet-stream",
    inline: false,
    width: null,
    height: null,
    extension: "bin",
  };
}

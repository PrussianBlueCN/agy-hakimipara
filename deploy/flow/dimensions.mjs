// Check downloaded originals, never request an upscale or resample to meet a target.
export function dimensions(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return null;
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.toString('ascii',12,16) === 'IHDR') {
    return {width:bytes.readUInt32BE(16), height:bytes.readUInt32BE(20)};
  }
  if (bytes.readUInt16BE(0) === 0xffd8) {
    let at = 2;
    while (at + 4 <= bytes.length && bytes[at] === 0xff) {
      while (bytes[at] === 0xff) at++;
      const marker = bytes[at++];
      if (marker === 0xda || marker === 0xd9 || at+2 > bytes.length) break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      const len = bytes.readUInt16BE(at);
      if (len < 2 || at + len > bytes.length) break;
      if (len >= 8 && [0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        return {width:bytes.readUInt16BE(at+5),height:bytes.readUInt16BE(at+3)};
      }
      at += len;
    }
  }
  if (bytes.length >= 30 && bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') {
    switch (bytes.toString('ascii',12,16)) {
      case 'VP8X': return {width:bytes.readUIntLE(24,3)+1, height:bytes.readUIntLE(27,3)+1};
      case 'VP8 ': return {width:bytes.readUInt16LE(26)&16383, height:bytes.readUInt16LE(28)&16383};
      case 'VP8L': {
        const bits = bytes.readUInt32LE(21);
        return {width:(bits & 16383)+1, height:((bits >>> 14) & 16383)+1};
      }
    }
  }
  return null;
}

export function matchesSize(size, resolution, aspect) {
  if (!size?.width || !size.height) return false;
  const {width, height} = size;
  const [a,b] = aspect.split(':').map(Number);
  // Flow rounds dimensions to image model tile boundaries.
  if (Math.abs((width * b) / (height * a) - 1) > 0.04) return false;
  const side = Math.max(width, height);
  return resolution === '2K' ? side >= 2000 && side <= 3000 : side >= 960 && side <= 1510;
}

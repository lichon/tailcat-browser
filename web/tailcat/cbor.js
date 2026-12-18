// Minimal CBOR decoder for tailcat addresses (definite-length items only).

export function decodeCBOR(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  let off = 0;

  function need(n) {
    if (off + n > view.length) throw new Error("truncated CBOR");
  }

  function readUint(ai) {
    if (ai < 24) return ai;
    if (ai === 24) { need(1); return view[off++]; }
    if (ai === 25) { need(2); const v = dv.getUint16(off); off += 2; return v; }
    if (ai === 26) { need(4); const v = dv.getUint32(off); off += 4; return v; }
    if (ai === 27) {
      need(8);
      const v = dv.getBigUint64(off);
      off += 8;
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR integer too large");
      return Number(v);
    }
    throw new Error("unsupported CBOR additional info");
  }

  function readKey() {
    const b = view[off];
    const major = b >> 5;
    if (major === 3) return decodeItem();
    if (major === 0 || major === 1) {
      const v = decodeItem();
      return String(v);
    }
    return String(decodeItem());
  }

  function decodeItem() {
    need(1);
    const b = view[off++];
    const major = b >> 5;
    const ai = b & 31;
    if (ai === 31) throw new Error("indefinite CBOR not supported");
    switch (major) {
      case 0:
        return readUint(ai);
      case 1:
        return -1 - readUint(ai);
      case 2: {
        const len = readUint(ai);
        need(len);
        const out = view.slice(off, off + len);
        off += len;
        return out;
      }
      case 3: {
        const len = readUint(ai);
        need(len);
        const out = new TextDecoder().decode(view.subarray(off, off + len));
        off += len;
        return out;
      }
      case 4: {
        const len = readUint(ai);
        const out = [];
        for (let i = 0; i < len; i++) out.push(decodeItem());
        return out;
      }
      case 5: {
        const len = readUint(ai);
        const out = {};
        for (let i = 0; i < len; i++) {
          const k = readKey();
          out[k] = decodeItem();
        }
        return out;
      }
      case 6:
        readUint(ai);
        return decodeItem();
      case 7:
        if (ai === 20) return false;
        if (ai === 21) return true;
        if (ai === 22 || ai === 23) return null;
        if (ai === 25) { need(2); off += 2; return 0; }
        if (ai === 26) { need(4); off += 4; return 0; }
        if (ai === 27) { need(8); off += 8; return 0; }
        return null;
      default:
        throw new Error("unsupported CBOR major type");
    }
  }

  const value = decodeItem();
  if (off !== view.length) throw new Error("trailing bytes after CBOR value");
  return value;
}

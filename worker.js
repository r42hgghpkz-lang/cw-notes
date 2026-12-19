/* Web Worker: AES-256-GCM decrypt + fflate unzlib using non-extractable DEK CryptoKey */
importScripts('./fflate.min.js');

const dec = new TextDecoder();
const enc = new TextEncoder();

self.onmessage = async (ev) => {
  const { id, buf, dekKey, aadStr, decodeJson } = ev.data;
  try {
    const u8 = new Uint8Array(buf);
    if (u8.byteLength < 12 + 9 + 16) {
      throw new Error('Encrypted blob too short');
    }
    const iv = u8.subarray(0, 12);
    const ct = u8.subarray(12);
    const ptBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(aadStr) },
      dekKey,
      ct
    );
    const pt = new Uint8Array(ptBuf);
    if (pt.byteLength < 9) {
      throw new Error('Decrypted frame too short');
    }
    const view = new DataView(pt.buffer, pt.byteOffset, pt.byteLength);
    const flags = pt[0];
    const origLen = view.getUint32(1, false);
    const bodyLen = view.getUint32(5, false);
    if (9 + bodyLen > pt.byteLength) {
      throw new Error('Corrupt frame length');
    }
    const body = pt.subarray(9, 9 + bodyLen);
    const out = (flags & 1) ? self.fflate.unzlibSync(body) : body.slice();
    if (out.byteLength !== origLen) {
      throw new Error('Frame size mismatch');
    }
    if (decodeJson) {
      const parsed = JSON.parse(dec.decode(out));
      self.postMessage({ id, ok: true, json: parsed });
    } else {
      self.postMessage({ id, ok: true, buf: out.buffer }, [out.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};

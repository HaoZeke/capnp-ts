/** Zero a builder object. layout.c++ zeroObject and zeroPointerAndFars. */
import { loadU32 } from "./endian.ts";
import { CapnpError, WireKind } from "./kinds.ts";
import { wpMakeCap } from "./pointer.ts";

const BITS = [0, 1, 8, 16, 32, 64];

export interface ZeroArena { segs: { data: Uint8Array }[]; segBytes(seg: number): Uint8Array; storeW(seg: number, word: number, w: bigint): void; dropCap(index: number): void; injectCap(hook: unknown): number; }

function segData(b: ZeroArena, seg: number): Uint8Array {
  const s = b.segs[seg]; if (!s) throw new CapnpError("SEGMENT", `invalid segment id: ${seg}`); return s.data;
}
function wipe(data: Uint8Array, word: number, n: number): void {
  if (n > 0 && word >= 0) data.fill(0, word * 8, (word + n) * 8);
}
function off30(lo: number): number {
  const u = (lo >>> 2) & 0x3fffffff; return u >= 0x20000000 ? u - 0x40000000 : u;
}

function zeroStruct(b: ZeroArena, seg: number, data: Uint8Array, at: number, hi: number): void {
  const dw = hi & 0xffff;
  const pw = hi >>> 16;
  if (at >= 0 && pw > 0) for (let i = 0; i < pw; i++) zeroObject(b, seg, at + dw + i);
  wipe(data, at, dw + pw);
}
function zeroPrimList(data: Uint8Array, at: number, hi: number): void {
  const bits = (hi >>> 3) * BITS[hi & 7]!;
  wipe(data, at, bits <= 0 ? 0 : Math.floor((bits + 63) / 64));
}
function zeroPointerList(b: ZeroArena, seg: number, data: Uint8Array, at: number, hi: number): void {
  const count = hi >>> 3;
  if (at >= 0) for (let i = 0; i < count; i++) zeroObject(b, seg, at + i);
  wipe(data, at, count);
}
function zeroComposite(b: ZeroArena, seg: number, data: Uint8Array, at: number): void {
  const tlo = loadU32(data, at * 8);
  const thi = loadU32(data, at * 8 + 4);
  if ((tlo & 3) !== WireKind.Struct) throw new CapnpError("KIND", "Don't know how to handle non-STRUCT inline composite.");
  const dw = thi & 0xffff;
  const pw = thi >>> 16;
  const n = (tlo >>> 2) & 0x1fffffff;
  if (pw > 0) {
    let pos = at + 1;
    for (let i = 0; i < n; i++) { pos += dw; for (let j = 0; j < pw; j++) zeroObject(b, seg, pos++); }
  }
  wipe(data, at, Number(1n + BigInt(n) * BigInt(dw + pw)));
}
function zeroBody(b: ZeroArena, seg: number, at: number, lo: number, hi: number): void {
  const data = segData(b, seg);
  const kind = lo & 3;
  if (kind === WireKind.Struct) { zeroStruct(b, seg, data, at, hi); return; }
  if (kind !== WireKind.List) throw new CapnpError("KIND", kind === WireKind.Far ? "Unexpected FAR pointer." : "Unexpected OTHER pointer.");
  const esize = hi & 7;
  if (esize < 6) { zeroPrimList(data, at, hi); return; }
  if (esize === 6) { zeroPointerList(b, seg, data, at, hi); return; }
  zeroComposite(b, seg, data, at);
}

function zeroFar(b: ZeroArena, lo: number, hi: number): void {
  const data = segData(b, hi >>> 0);
  const off = (lo >>> 3) & 0x1fffffff;
  if ((lo & 4) !== 0) {
    const base = off * 8;
    zeroBody(b, loadU32(data, base + 4), (loadU32(data, base) >>> 3) & 0x1fffffff, loadU32(data, base + 8), loadU32(data, base + 12));
    wipe(data, off, 2);
    return;
  }
  zeroObject(b, hi >>> 0, off);
  wipe(data, off, 1);
}

export function zeroObject(b: ZeroArena, seg: number, word: number): void {
  const data = segData(b, seg);
  if (word < 0 || (word + 1) * 8 > data.length) return;
  const lo = loadU32(data, word * 8);
  const hi = loadU32(data, word * 8 + 4);
  if ((lo | hi) === 0) return;
  const kind = lo & 3;
  if (kind === WireKind.List && (hi & 7) < 6) { zeroPrimList(data, word + 1 + off30(lo), hi); return; } else if (kind === WireKind.Struct || kind === WireKind.List) { zeroBody(b, seg, word + 1 + off30(lo), lo, hi); return; }
  if (kind === WireKind.Far) { zeroFar(b, lo, hi); return; }
  if (lo !== 3) throw new CapnpError("KIND", "Unknown pointer type.");
  b.dropCap(hi >>> 0);
}

export function zeroPointerAndFars(b: ZeroArena, seg: number, word: number): void {
  const data = b.segBytes(seg);
  const lo = loadU32(data, word * 8);
  if ((lo & 3) === WireKind.Far) wipe(segData(b, loadU32(data, word * 8 + 4)), (lo >>> 3) & 0x1fffffff, (lo & 4) !== 0 ? 2 : 1);
  data.fill(0, word * 8, word * 8 + 8);
}

export function writeCap(b: ZeroArena, seg: number, word: number, hook: unknown): void {
  zeroObject(b, seg, word);
  if (hook == null) { b.storeW(seg, word, 0n); return; }
  b.storeW(seg, word, wpMakeCap(b.injectCap(hook)));
}

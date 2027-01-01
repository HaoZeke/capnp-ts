/**
 * Cap'n Proto canonical form (encoding.html#canonicalization).
 *
 * Output is a raw single segment: first word is the root pointer, no segment
 * table. Objects are laid out in preorder; struct data and pointer sections
 * drop trailing zero words / null pointers; composite list elements share one
 * uniform trimmed size. Capability pointers are rejected.
 *
 * Algorithm mirrors capnp-janet capnp_canonical.c / capnp-fortran
 * capnp_canonical.f90 (preorder copy into one segment).
 */

import { nestingLimitMessage } from "./limits.ts";
import { copyReadLog, readCopyChild } from "./copy-reads.ts";
import { storeU64 } from "./endian.ts";
import {
  CapnpError,
  ElemSize,
  clearTrailingListBits,
  exactProduct,
  listStepBits,
  primitiveBodySize,
  PtrKind,
  WORD_BYTES,
  WireKind,
} from "./kinds.ts";
import { Message, Ptr, pointerFieldIsNull, type RecoverableReadError } from "./message.ts";
import { copyPointerError } from "./recover.ts";
import { countChildren, totalSize } from "./size.ts";
import {
  wpCompositeElementCount,
  wpKind,
  wpListCount,
  wpListEsize,
  wpMakeCap,
  wpMakeList,
  wpMakeStruct,
  wpOffset,
  wpStructDwords,
  wpStructPwords,
} from "./pointer.ts";

// --- truncation --------------------------------------------------------------

/** Trailing zero words dropped from a struct's data section. */
function trimmedDwords(p: Ptr): number {
  let nd = p.dwords;
  while (nd > 0) {
    if (p.msg.readWord(p.seg, p.word + nd - 1) !== 0n) break;
    nd--;
  }
  return nd;
}

/**
 * Trailing null pointers dropped from a struct's pointer section. A slot is
 * null only when its wire word is zero, and the check reads no object, so it
 * spends no traversal budget.
 */
function trimmedPwords(p: Ptr): number {
  let np = p.pwords;
  while (np > 0) {
    if (p.msg.readWord(p.seg, p.word + p.dwords + np - 1) !== 0n) break;
    np--;
  }
  return np;
}


/**
 * Report each non-null element pointer of a struct list whose elements are
 * past the nesting limit, as C++ `totalSize` does. The copy reads none of
 * them, so these reports are not repeated.
 */
function reportElementPointers(list: Ptr, text: string): void {
  for (let i = 0; i < list.count; i++) {
    const at = list.word + i * list.stepWords + list.dwords;
    for (let k = 0; k < list.pwords; k++) {
      if (list.msg.readWord(list.seg, at + k) === 0n) continue;
      unrepeated = true;
      try {
        list.msg.recover(text, "capnp/layout.c++:786");
      } finally {
        unrepeated = false;
      }
    }
  }
}

function hasElementPointer(list: Ptr): boolean {
  if (list.pwords === 0) return false;
  for (let i = 0; i < list.count; i++) {
    const at = list.word + i * list.stepWords + list.dwords;
    for (let k = 0; k < list.pwords; k++) {
      if (list.msg.readWord(list.seg, at + k) !== 0n) return true;
    }
  }
  return false;
}

/** Set while `canonicalCopy` models the C++ copy alone, without the `totalSize` checks. */
let copyOnlyWalk = false;
/** Set when the copy reads of a canonicalize with `onRecoverable` exceed the budget. */
let copyOverran = false;
/** Set when the copy of a canonicalize with `onRecoverable` reports what `totalSize` does not. */
let copyReports = false;
/** Set for one report of `totalSize` that the copy does not repeat. Read and cleared by the handler. */
let unrepeated = false;

const GET_STRUCT_ELEMENT_LINE = "capnp/layout.c++:3165";

/**
 * Uniform trimmed element sizes for a composite list: max over all elements
 * (canonical lists share one tag).
 */
function compositeTrim(list: Ptr): { nd: number; np: number } {
  const m = list.msg;
  const pastLimit = list.depth >= 0 && list.depth + 1 >= m.depthLimit;
  // capnp-C++ canonicalize runs totalSize before the copy. totalSize reaches a
  // non-null element pointer with the list's limit and reports it with its own
  // text, before getStructElement checks the element.
  if (!copyOnlyWalk && pastLimit && hasElementPointer(list)) {
    const text = nestingLimitMessage(m.depthLimit - list.depth - 1, true);
    if (m.onRecoverable === undefined) throw new CapnpError("DEPTH", text);
    reportElementPointers(list, text);
  }
  if (list.count === 0) return { nd: 0, np: 0 };
  if (pastLimit && m.onRecoverable !== undefined) {
    // `getStructElement` reports each element and gives the copy an empty
    // struct. Only the copy reads elements, so `cppCopy` reports them.
    if (copyOnlyWalk) {
      const text = nestingLimitMessage(m.depthLimit - list.depth - 1);
      for (let i = 0; i < list.count; i++) m.recover(text, GET_STRUCT_ELEMENT_LINE);
    } else {
      copyReports = true;
    }
    return { nd: 0, np: 0 };
  }
  // capnp-C++ checks the nesting limit on each element, even a zero-size one.
  let first: Ptr;
  try {
    first = list.listGetStruct(0);
  } catch (e) {
    // `getStructElement` past the limit gives an empty struct to the copy.
    if (copyOnlyWalk) return { nd: 0, np: 0 };
    throw new CopyOnly(e);
  }
  if (list.stepWords === 0) return { nd: 0, np: 0 };
  let nd = trimmedDwords(first);
  let np = trimmedPwords(first);
  for (let i = 1; i < list.count; i++) {
    const el = list.listGetStruct(i);
    const td = trimmedDwords(el);
    const tp = trimmedPwords(el);
    if (td > nd) nd = td;
    if (tp > np) np = tp;
  }
  return { nd, np };
}

/**
 * An error of the canonical copy that C++ `totalSize` does not raise: a
 * capability, or struct list elements past the nesting limit. C++ meets it
 * only after `totalSize` has walked the whole message.
 */
class CopyOnly {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

// --- single-segment builder --------------------------------------------------

const BUFFER_MSG = "expected !allocated; FlatMessageBuilder's buffer was not large enough.";

class CanonBuilder {
  data: Uint8Array;
  words = 0;
  /** The C++ `FlatMessageBuilder` buffer that `cppCopy` models. */
  limit = Number.POSITIVE_INFINITY;

  constructor(initialWords = 16) {
    this.data = new Uint8Array(Math.max(initialWords, 1) * WORD_BYTES);
  }

  private ensure(needWords: number): void {
    const needBytes = needWords * WORD_BYTES;
    if (needBytes <= this.data.length) return;
    let ncap = this.data.length || WORD_BYTES;
    while (ncap < needBytes) ncap *= 2;
    const next = new Uint8Array(ncap);
    next.set(this.data);
    this.data = next;
  }

  /** Allocate `n` zeroed words; return starting word index. */
  alloc(n: number): number {
    if (n === 0) return this.words;
    if (this.words + n > this.limit) throw new CapnpError("CANONICAL", BUFFER_MSG);
    this.ensure(this.words + n);
    const start = this.words;
    this.words += n;
    return start;
  }

  storeWord(word: number, v: bigint): void {
    storeU64(this.data, word * WORD_BYTES, v);
  }

  copyBytesFrom(destWord: number, src: Ptr, nbytes: number): void {
    if (nbytes <= 0) return;
    const seg = src.msg.segs[src.seg]!;
    const s = src.word * WORD_BYTES + (src.bodyByte || 0);
    this.data.set(seg.data.subarray(s, s + nbytes), destWord * WORD_BYTES);
  }

  finish(): Uint8Array {
    return this.data.subarray(0, this.words * WORD_BYTES);
  }
}

function writeStructBodyData(
  b: CanonBuilder,
  bodyWord: number,
  nd: number,
  src: Ptr,
): void {
  let nbytes = Math.min(nd, src.dwords) * WORD_BYTES;
  if (src.dataBits > 0) {
    nbytes = Math.min(nbytes, (src.dataBits + 7) >>> 3);
  }
  b.copyBytesFrom(bodyWord, src, nbytes);
}

function copyPtrToWord(
  b: CanonBuilder,
  slotWord: number,
  src: Ptr,
  depth: number,
): void {
  if (depth > src.msg.depthLimit) {
    throw new CapnpError("DEPTH", "canonical copy depth exceeded");
  }
  if (src.kind === PtrKind.Null) {
    b.storeWord(slotWord, 0n);
    return;
  }
  if (src.kind === PtrKind.Cap) {
    const err = new CapnpError("CANONICAL", "Cannot create a canonical message with a capability");
    if (src.msg.onRecoverable === undefined) throw new CopyOnly(err);
    // `totalSize` counts a capability, so only the copy reports it.
    if (!copyOnlyWalk) {
      copyReports = true;
      b.storeWord(slotWord, 0n);
      return;
    }
    src.msg.recover(err.message, "capnp/layout.c++:2086");
    // `copyPointer` goes on to copy the capability. A cap table entry makes
    // a capability pointer, which fails `isCanonical`.
    const slots = src.msg.capSlots;
    if (slots !== null && src.count >= 0 && src.count < slots.length && slots[src.count] != null) {
      b.storeWord(slotWord, wpMakeCap(src.count));
      return;
    }
    src.msg.recover("Message contained invalid capability pointer.", "capnp/layout.c++:2097");
    b.storeWord(slotWord, 0n);
    return;
  }
  if (src.kind === PtrKind.List) {
    writeListToSlot(b, slotWord, src, depth);
    return;
  }
  if (src.kind === PtrKind.Struct) {
    const nd = trimmedDwords(src);
    const np = trimmedPwords(src);
    if (nd === 0 && np === 0) {
      b.storeWord(slotWord, wpMakeStruct(-1, 0, 0));
      return;
    }
    const body = b.alloc(nd + np);
    const off = body - slotWord - 1;
    b.storeWord(slotWord, wpMakeStruct(off, nd, np));
    writeStructBodyData(b, body, nd, src);
    for (let k = 0; k < np; k++) {
      const cslot = body + nd + k;
      if (k < src.pwords) {
        if (src.msg.onRecoverable === undefined) {
          copyPtrToWord(b, cslot, src.getP(k, "copy"), depth + 1);
        } else {
          copyPtrToWord(b, cslot, readCopyChild(src, k, false), depth + 1);
        }
      } else {
        b.storeWord(cslot, 0n);
      }
    }
    return;
  }
  throw new CapnpError("KIND", "unhandled pointer kind in canonical copy");
}

/**
 * Composite element `i` as C++ `copyPointer` and `totalSize` see it: its
 * pointers are read with the list's own nesting limit, without the level and
 * the check that `getStructElement` adds.
 */
function copyElement(list: Ptr, i: number): Ptr {
  return Ptr.struct(
    list.msg,
    list.seg,
    list.word + i * list.stepWords,
    list.dwords,
    list.pwords,
    list.depth,
  );
}

function writeListToSlot(
  b: CanonBuilder,
  slotWord: number,
  list: Ptr,
  depth: number,
): void {
  const n = list.count;
  const esize = list.esize;

  if (esize === ElemSize.Composite) {
    const { nd, np } = compositeTrim(list);
    const step = nd + np;
    const content = exactProduct(n, step);
    const tagWord = b.alloc(1 + content);
    // Tag word reuses struct layout: offset field holds element count.
    b.storeWord(tagWord, wpMakeStruct(n, nd, np));
    const off = tagWord - slotWord - 1;
    // List count field = content words excluding tag.
    b.storeWord(slotWord, wpMakeList(off, ElemSize.Composite, content));
    const first = tagWord + 1;
    // Zero-sized elements contribute no words. Walking `n` would amplify.
    if (step > 0) {
      for (let i = 0; i < n; i++) {
        const el = copyElement(list, i);
        writeStructBodyData(b, first + i * step, nd, el);
        for (let k = 0; k < np; k++) {
          const cslot = first + i * step + nd + k;
          if (k < el.pwords) {
            if (el.msg.onRecoverable === undefined) {
              copyPtrToWord(b, cslot, el.getP(k, "copy"), depth + 1);
            } else {
              copyPtrToWord(b, cslot, readCopyChild(el, k, false), depth + 1);
            }
          } else {
            b.storeWord(cslot, 0n);
          }
        }
      }
    }
    return;
  }

  if (esize === ElemSize.Pointer) {
    const listStart = b.alloc(n);
    const off = listStart - slotWord - 1;
    b.storeWord(slotWord, wpMakeList(off, ElemSize.Pointer, n));
    for (let i = 0; i < n; i++) {
      if (list.msg.onRecoverable === undefined) {
        copyPtrToWord(b, listStart + i, list.listGetP(i, "copy"), depth + 1);
      } else {
        copyPtrToWord(b, listStart + i, readCopyChild(list, i, true), depth + 1);
      }
    }
    return;
  }

  // Primitive lists (void / bit / byte / two / four / eight).
  const stepBits = listStepBits(esize);
  if (stepBits < 0) {
    throw new CapnpError("KIND", `bad list esize ${esize}`);
  }
  const { nbytes, nwords } = primitiveBodySize(n, stepBits);
  const start = b.alloc(nwords);
  if (nwords > 0) {
    const seg = list.msg.segs[list.seg]!;
    const srcOff = list.word * WORD_BYTES;
    b.data.set(
      seg.data.subarray(srcOff, srcOff + nbytes),
      start * WORD_BYTES,
    );
    clearTrailingListBits(b.data, start * WORD_BYTES, n, stepBits);
  }
  const off = start - slotWord - 1;
  b.storeWord(slotWord, wpMakeList(off, esize, n));
}

/**
 * Canonical bytes of a message's root object: one raw segment starting with
 * the root pointer (no segment table). Matches `capnp convert binary:canonical`.
 *
 * Without `limits` (undefined or null), the message's own nesting limit applies and the words read
 * are charged to its traversal budget, as with a C++ `MessageReader`. With
 * `limits`, a fresh budget of those limits is used and the message is not
 * charged.
 *
 * With an `onRecoverable` handler on `message`, a pointer below the root that
 * capnp-C++ cannot copy is reported there and written as null, and the
 * elements of a struct list past the nesting limit are copied as empty
 * structs, as capnp-C++ does. A missing root pointer, or a root word the
 * traversal budget cannot pay for, is reported and the root copies as the
 * empty struct. When a null pointer leaves the result out of canonical form,
 * canonicalize throws `CapnpError("CANONICAL")` with the text of the C++
 * assertion `expected builder.isCanonical()` after the reports.
 */
export function canonicalize(
  message: Message,
  limits?: { traversalWords?: number; depthLimit?: number } | null,
): Uint8Array {
  // Without a root pointer `root` throws the C++ text before a reader is made,
  // or reports it and reads the empty struct that C++ copies.
  if (message.segmentCount === 0 || message.segWords(0) === 0) {
    message.root("struct");
    return emptyStructRoot();
  }
  if (limits != null) {
    // Explicit limits read a fresh Message over the same segment bodies and
    // leave the caller's traversal budget alone.
    const fresh = Message.fromSegments(message.segments, {
      ...limits,
      segmentLimit: message.segments.length,
    });
    fresh.onRecoverable = message.onRecoverable;
    fresh.capSlots = message.capSlots;
    return canonicalizeFresh(fresh);
  }
  // C++ canonicalize reads through the MessageReader: its nesting limit
  // applies, and the words it reads come out of the reader's traversal budget.
  const fresh = Message.fromSegments(message.segments, {
    traversalWords: message.traversalLeft,
    depthLimit: message.depthLimit,
    segmentLimit: message.segments.length,
  });
  fresh.onRecoverable = message.onRecoverable;
  fresh.capSlots = message.capSlots;
  try {
    return canonicalizeFresh(fresh);
  } finally {
    message.traversalLeft = fresh.traversalLeft;
  }
}

/** The canonical form of the empty struct: a root pointer with offset -1. */
function emptyStructRoot(): Uint8Array {
  const out = new Uint8Array(WORD_BYTES);
  storeU64(out, 0, wpMakeStruct(-1, 0, 0));
  return out;
}

/**
 * Call the caller's `onRecoverable` handler with the state of this walk set
 * aside, so that a canonicalize inside the handler starts from the defaults.
 */
function callHandler(handler: (error: RecoverableReadError) => void, error: RecoverableReadError): void {
  const walk = copyOnlyWalk;
  const overran = copyOverran;
  const reports = copyReports;
  copyOnlyWalk = false;
  copyOverran = false;
  copyReports = false;
  try {
    handler(error);
  } finally {
    copyOnlyWalk = walk;
    copyOverran = overran;
    copyReports = reports;
  }
}

/**
 * With `onRecoverable` set, C++ records each pointer it cannot copy and then
 * asserts `builder.isCanonical()`. A pointer left null can leave the copy out
 * of canonical form, and then the assertion fails and no bytes come back.
 */
function canonicalizeFresh(fresh: Message): Uint8Array {
  const handler = fresh.onRecoverable;
  if (handler === undefined) return canonicalCopy(fresh);
  let recorded = false;
  const startLeft = fresh.traversalLeft;
  // Copy-phase texts of the first-pass reports, with how many are pending.
  const pending = new Map<string, number>();
  fresh.onRecoverable = (error) => {
    recorded = true;
    if (!unrepeated) {
      const text = copyPointerError(error).description;
      pending.set(text, (pending.get(text) ?? 0) + 1);
    }
    unrepeated = false;
    callHandler(handler, error);
  };
  let out: Uint8Array;
  copyOverran = false;
  copyReports = false;
  try {
    out = canonicalCopy(fresh);
  } finally {
    fresh.onRecoverable = handler;
  }
  const overran = copyOverran;
  const replay = copyReports;
  copyOverran = false;
  copyReports = false;
  if (recorded || overran || replay) {
    // The copy reads the pointers the first pass reported again; a copy
    // report whose text is still pending is that fault and is not repeated.
    const copied = cppCopy(fresh, startLeft, (error) => {
      if (error.location === GET_STRUCT_ELEMENT_LINE) return callHandler(handler, error);
      const left = pending.get(error.description);
      if (left === undefined) return callHandler(handler, error);
      if (left === 1) pending.delete(error.description);
      else pending.set(error.description, left - 1);
    });
    if (copied !== null) out = copied;
    else if (overran) chargeCopyReads(fresh);
    const built = Message.fromSegments([out], {
      traversalWords: Number.POSITIVE_INFINITY,
      depthLimit: Number.POSITIVE_INFINITY,
    });
    if (!isCanonical(built)) throw new CapnpError("CANONICAL", "expected builder.isCanonical()");
  }
  return out;
}

/**
 * The copy of C++ canonicalize, into a buffer of `totalSize() + 1` words.
 * When `totalSize` stops on the traversal budget it counts less and gives the
 * counted words back, and the copy that follows reads with the budget left:
 * it can leave other pointers null than the size walk did, or write more than
 * was counted and overrun the buffer. Null when the root cannot be read.
 */
function cppCopy(
  fresh: Message,
  startLeft: number,
  reportCopy?: (error: RecoverableReadError) => void,
): Uint8Array | null {
  const open = (traversalWords: number) => {
    const m = Message.fromSegments(fresh.segments, {
      traversalWords,
      depthLimit: fresh.depthLimit,
      segmentLimit: fresh.segments.length,
    });
    m.onRecoverable = () => {};
    m.capSlots = fresh.capSlots;
    return m;
  };
  let buffer: number;
  let copy: Message;
  try {
    const sized = open(startLeft);
    let rootFailed = false;
    sized.onRecoverable = () => void (rootFailed = true);
    const root = sized.root("struct");
    if (rootFailed) return null;
    const rootCharge = startLeft - sized.traversalLeft;
    sized.onRecoverable = () => {};
    buffer = totalSize(root).wordCount + 1;
    // `canonicalCopy` reads the root again.
    copy = open(sized.traversalLeft + rootCharge);
  } catch {
    return null;
  }
  copy.copyOnly = true;
  let handlerThrew = false;
  if (reportCopy !== undefined) {
    copy.onRecoverable = (error) => {
      try {
        reportCopy(copyPointerError(error));
      } catch (err) {
        handlerThrew = true;
        throw err;
      }
    };
  }
  try {
    const copied = canonicalCopy(copy, buffer);
    fresh.traversalLeft = copy.traversalLeft;
    return copied;
  } catch (e) {
    if (handlerThrew || (e instanceof CapnpError && e.message === BUFFER_MSG)) {
      fresh.traversalLeft = copy.traversalLeft;
      throw e;
    }
    return null;
  }
}

function canonicalCopy(fresh: Message, bufferWords?: number): Uint8Array {
  // `getRoot<AnyStruct>` rejects another kind before it reads the object.
  const root = fresh.root("struct");
  const b = new CanonBuilder(Math.max(64, estimateWords(fresh)));
  const rootWord = b.alloc(1);
  // StructReader::canonicalize of a null struct is the empty-struct pointer.
  if (root.kind === PtrKind.Null) {
    b.storeWord(rootWord, wpMakeStruct(-1, 0, 0));
    return b.finish();
  }
  if (bufferWords !== undefined) {
    b.limit = bufferWords;
    copyOnlyWalk = true;
    try {
      copyPtrToWord(b, rootWord, root, 0);
    } finally {
      copyOnlyWalk = false;
    }
    return b.finish();
  }
  fresh.deferredCopyWords = 0;
  const afterRoot = fresh.traversalLeft;
  try {
    copyPtrToWord(b, rootWord, root, 0);
  } catch (e) {
    if (e instanceof CopyOnly) chargeUntilCopyError(fresh, root, afterRoot, e.error);
    throw e;
  }
  // totalSize refunds the root struct before copyPointer charges the deferred
  // words. C++ `unread` gives the words back even when the deferred words are
  // fewer.
  fresh.traversalLeft += root.dwords + root.pwords;
  if (fresh.deferredCopyWords <= fresh.traversalLeft) {
    fresh.traversalLeft -= fresh.deferredCopyWords;
  } else if (fresh.onRecoverable !== undefined) {
    copyOverran = true;
  } else {
    chargeCopyReads(fresh);
  }
  return b.finish();
}

/**
 * Charge the copy reads of a canonicalize that exceeds the budget one at a
 * time, as C++ `copyPointer` does: the read that fails deducts nothing, and
 * the reads before it stay deducted. A size walk of the root lists them
 * without copying bytes.
 */
function chargeCopyReads(fresh: Message): void {
  const again = Message.fromSegments(fresh.segments, {
    traversalWords: Number.POSITIVE_INFINITY,
    depthLimit: fresh.depthLimit,
    segmentLimit: fresh.segments.length,
  });
  const reads: number[] = [];
  const root = again.root("struct");
  again.deferredCopyWords = 0;
  copyReadLog.reads = reads;
  try {
    countChildren(root, { words: 0, caps: 0 });
  } finally {
    copyReadLog.reads = null;
  }
  // totalSize gives back every object it counted before copyPointer reads any.
  for (const w of reads) if (w < 0) fresh.traversalLeft -= w;
  for (const w of reads) if (w > 0) fresh.charge(w);
}

/**
 * Redo the charges of a canonicalize that stopped at a copy-only error in the
 * C++ order, then throw: `totalSize` walks the whole message and may fail on
 * a later object, it gives back the words it counted, and `copyPointer`
 * charges its reads one at a time up to the one that fails.
 */
function chargeUntilCopyError(fresh: Message, root: Ptr, afterRoot: number, error: unknown): never {
  fresh.traversalLeft = afterRoot;
  fresh.deferredCopyWords = 0;
  const counter = { words: root.dwords + root.pwords, caps: 0 };
  countChildren(root, counter);
  fresh.traversalLeft += counter.words;
  const again = Message.fromSegments(fresh.segments, {
    traversalWords: Number.POSITIVE_INFINITY,
    depthLimit: fresh.depthLimit,
    segmentLimit: fresh.segments.length,
  });
  const reads: number[] = [];
  const againRoot = again.root("struct");
  again.deferredCopyWords = 0;
  copyReadLog.reads = reads;
  try {
    countChildren(againRoot, { words: 0, caps: 0 }, true);
  } catch {
    // The size walk above passed, so the only error left is the copy's own.
  } finally {
    copyReadLog.reads = null;
  }
  for (const w of reads) if (w > 0) fresh.charge(w);
  throw error;
}

/** Upper bound for output words: sum of segment sizes + root pointer headroom. */
function estimateWords(message: Message): number {
  let n = 1;
  for (const s of message.segments) {
    n += s.byteLength / WORD_BYTES;
  }
  return n;
}

/**
 * Parse a stream-framed Cap'n message and emit canonical raw segment bytes.
 */
export function canonicalizeFlat(framed: Uint8Array): Uint8Array {
  return canonicalize(Message.fromFlat(framed));
}

/**
 * Wrap a raw single-segment payload (no stream table; word 0 is the root
 * pointer) as a Message for canonicalize / readers.
 */
export function messageFromRawSegment(
  raw: Uint8Array,
  limits?: { traversalWords?: number; depthLimit?: number },
): Message {
  if (raw.byteLength % WORD_BYTES !== 0) {
    throw new CapnpError("FRAMING", "raw segment length not word-aligned");
  }
  if (raw.byteLength === 0) {
    throw new CapnpError("FRAMING", "empty raw segment");
  }
  return Message.fromSegments([raw], limits);
}

/**
 * Cap'n Proto 1.6.1 `MessageReader::isCanonical`: one segment, preorder
 * layout, truncated struct sections, and zero padding in partial list bytes.
 */
export function isCanonical(message: Message): boolean {
  const words = message.segmentCount > 0 ? message.segWords(0) : 0;
  if (words < 1) return false;
  // tryGetSegment(1) is null for an empty segment, and later ones are not looked at.
  if (message.segmentCount > 1 && message.segWords(1) > 0) return false;
  chargeCanonical(message, 1);
  const head = { at: 1 };
  if (!pointerCanonical(message, 0, 0, head, 0)) return false;
  return head.at === words;
}

function inRange(m: Message, word: number): boolean {
  return word >= 0 && word < m.segWords(0);
}

const CANON_OOB_TAIL =
  "This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema.";

function listOutOfBounds(): string {
  return `expected boundsCheck(segment, ptr, wordCount); Message contains out-of-bounds list pointer. ${CANON_OOB_TAIL}`;
}

function compositeListOutOfBounds(): string {
  return `expected boundsCheck(segment, ptr, wordCount + POINTER_SIZE_IN_WORDS); Message contains out-of-bounds list pointer. ${CANON_OOB_TAIL}`;
}

function chargeCanonical(m: Message, words: number): void {
  if (words > m.traversalLeft) {
    throw new CapnpError(
      "TRAVERSAL",
      "Exceeded message traversal limit.  See capnp::ReaderOptions.",
    );
  }
  m.charge(words);
}

function pointerCanonical(
  m: Message,
  seg: number,
  word: number,
  head: { at: number },
  depth: number,
): boolean {
  if (!inRange(m, word)) return false;
  const w = m.readWord(seg, word);
  if (w === 0n) return true;
  const kind = wpKind(w);
  if (kind === WireKind.Far || kind === WireKind.Cap) return false;
  if (depth >= m.depthLimit) {
    throw new CapnpError("DEPTH", nestingLimitMessage(m.depthLimit - depth));
  }
  const off = wpOffset(w);
  // `SegmentReader::checkOffset` lands an out-of-range offset on the segment
  // end, so a zero-sized object there still passes.
  const raw = word + 1 + off;
  const limit = m.segWords(seg);
  const target = raw >= 0 && raw <= limit ? raw : limit;
  if (kind === WireKind.Struct) {
    const dw = wpStructDwords(w);
    const pw = wpStructPwords(w);
    if (dw === 0 && pw === 0) return target === word;
    const body = structCanonical(m, seg, target, dw, pw, head, head, depth, true);
    return body.ok && body.dataTrunc && body.ptrTrunc;
  }
  if (kind === WireKind.List) return listCanonical(m, seg, word, w, target, head, depth);
  return false;
}

function structCanonical(
  m: Message,
  seg: number,
  loc: number,
  dw: number,
  pw: number,
  read: { at: number },
  ptrHead: { at: number },
  depth: number,
  viaPointer = false,
): { ok: boolean; dataTrunc: boolean; ptrTrunc: boolean } {
  const span = dw + pw;
  const last = loc + span - (span > 0 ? 1 : 0);
  if (!inRange(m, loc) || (span > 0 && !inRange(m, last))) {
    throw new CapnpError(
      "BOUNDS",
      `expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. ${CANON_OOB_TAIL}`,
    );
  }
  // List elements are read by `getStructElement`, which charges nothing.
  if (viaPointer) chargeCanonical(m, span);
  if (loc !== read.at) {
    return { ok: false, dataTrunc: false, ptrTrunc: false };
  }
  const dataTrunc = dw === 0 || m.readWord(seg, loc + dw - 1) !== 0n;
  // `getPointerField().isNull()` follows fars, so a corrupt last pointer throws.
  const ptrTrunc = pw === 0 || !pointerFieldIsNull(m, seg, loc + dw + pw - 1);
  read.at = loc + dw + pw;
  for (let i = 0; i < pw; i++) {
    if (!pointerCanonical(m, seg, loc + dw + i, ptrHead, depth + 1)) {
      return { ok: false, dataTrunc, ptrTrunc };
    }
  }
  return { ok: true, dataTrunc, ptrTrunc };
}

function listCanonical(
  m: Message,
  seg: number,
  _pointerWord: number,
  w: bigint,
  target: number,
  head: { at: number },
  depth: number,
): boolean {
  const esize = wpListEsize(w);
  if (esize === ElemSize.Composite) {
    // readListPointer validates before isCanonical() returns false.
    const content = wpListCount(w);
    if (!inRange(m, target) || !inRange(m, target + content)) {
      throw new CapnpError("BOUNDS", compositeListOutOfBounds());
    }
    chargeCanonical(m, content + 1);
    const tag = m.readWord(seg, target);
    const tagKind = wpKind(tag);
    if (tagKind !== WireKind.Struct) {
      throw new CapnpError(
        "KIND",
        `expected tag->kind() == WirePointer::STRUCT [${tagKind} == 0]; INLINE_COMPOSITE lists of non-STRUCT type are not supported.`,
      );
    }
    const dw = wpStructDwords(tag);
    const pw = wpStructPwords(tag);
    const nelem = wpCompositeElementCount(tag);
    const step = dw + pw;
    const actual = nelem * step;
    if (actual > content) {
      throw new CapnpError(
        "BOUNDS",
        `expected upgradeBound<uint64_t>(size) * wordsPerElement <= wordCount [${actual} <= ${content}]; INLINE_COMPOSITE list's elements overrun its word count.`,
      );
    }
    // Zero-size elements occupy no words, but the reader still charges one
    // word per element against the traversal limit.
    if (step === 0) chargeCanonical(m, nelem);
    if (target !== head.at) return false;
    if (actual !== content) return false;
    if (step === 0) {
      head.at = target + 1;
      return true;
    }
    const read = { at: target + 1 };
    const pointerHead = { at: target + 1 + content };
    let dataAny = false;
    let ptrAny = false;
    for (let i = 0; i < nelem; i++) {
      const elemDepth = depth + 1;
      if (elemDepth >= m.depthLimit) {
        throw new CapnpError("DEPTH", nestingLimitMessage(m.depthLimit - elemDepth));
      }
      const loc = read.at;
      const body = structCanonical(m, seg, loc, dw, pw, read, pointerHead, elemDepth);
      if (!body.ok) return false;
      dataAny = dataAny || body.dataTrunc;
      ptrAny = ptrAny || body.ptrTrunc;
    }
    if (read.at !== target + 1 + content) return false;
    head.at = pointerHead.at;
    return dataAny && ptrAny;
  }
  if (esize === ElemSize.Pointer) {
    const count = wpListCount(w);
    if (count > 0 && (!inRange(m, target) || !inRange(m, target + count - 1))) {
      throw new CapnpError("BOUNDS", listOutOfBounds());
    }
    chargeCanonical(m, count);
    if (target !== head.at) return false;
    head.at = target + count;
    for (let i = 0; i < count; i++) {
      if (!pointerCanonical(m, seg, target + i, head, depth + 1)) return false;
    }
    return true;
  }
  const stepBits = listStepBits(esize);
  if (stepBits < 0) return false;
  const count = wpListCount(w);
  if (stepBits === 0) {
    // A void list has no body. Charge one word per element, as the reader does.
    chargeCanonical(m, count);
    return target === head.at;
  }
  const bitSize = BigInt(count) * BigInt(stepBits);
  const wholeBytes = Number(bitSize / 8n);
  const leftover = Number(bitSize % 8n);
  const endWord = target + Number((bitSize + 63n) / 64n);
  if ((count > 0 && !inRange(m, target)) || endWord > m.segWords(seg)) {
    throw new CapnpError("BOUNDS", listOutOfBounds());
  }
  chargeCanonical(m, endWord - target);
  if (target !== head.at) return false;
  const data = m.segs[seg]!.data;
  let byte = head.at * WORD_BYTES + wholeBytes;
  if (leftover > 0) {
    const mask = (~((1 << leftover) - 1)) & 0xff;
    if ((data[byte]! & mask) !== 0) return false;
    byte++;
  }
  const endByte = endWord * WORD_BYTES;
  while (byte < endByte) {
    if (data[byte] !== 0) return false;
    byte++;
  }
  head.at = endWord;
  return true;
}

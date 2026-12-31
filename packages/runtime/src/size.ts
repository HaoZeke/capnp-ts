/**
 * Message size counts of C++ `AnyStruct::Reader::totalSize()`,
 * `AnyList::Reader::totalSize()` and `AnyPointer::Reader::targetSize()`.
 *
 * The walk is C++ `WireHelpers::totalSize`: every object below the start is
 * bounds-checked and charged to the message's traversal budget, a far pointer
 * charges its landing pad, and a non-null pointer past the nesting limit
 * throws "Message is too deeply-nested.". `totalSize` gives the counted words
 * back to the budget afterwards, as C++ `unread` does; `targetSize` does not.
 */

import { sizeWalkState } from "./copy-reads.ts";
import { CapnpError, ElemSize, PtrKind, listStepBits } from "./kinds.ts";
import { Message, Ptr } from "./message.ts";

/** C++ `capnp::MessageSize`. */
export interface MessageSize {
  /**
   * Words of every object reached, counting a struct list by the size of its
   * elements rather than its claimed word count, and no far pointer landing pads.
   */
  readonly wordCount: number;
  /** Capability pointers reached. */
  readonly capCount: number;
}

/** Running counts of one walk. */
export interface SizeCounter {
  words: number;
  caps: number;
}

const CANONICAL_CAP = "Cannot create a canonical message with a capability";

/**
 * Count the objects below the read object `p` (not `p` itself) the way C++
 * `WireHelpers::totalSize` visits them. The reads are the copy reads of a
 * canonical copy of `p`, in the same order. With `canonical`, the walk also
 * throws where only a canonical copy does: at a capability, and at a
 * non-empty struct list whose elements are past the nesting limit.
 */
export function countChildren(p: Ptr, counter: SizeCounter, canonical = false): void {
  if (p.kind === PtrKind.Struct) {
    for (let k = 0; k < p.pwords; k++) countTarget(p.getP(k, "copy"), counter, canonical);
    return;
  }
  if (p.kind !== PtrKind.List) return;
  const n = p.count;
  if (p.esize === ElemSize.Composite) {
    // `getStructElement` checks the nesting limit before an element is copied.
    if (canonical && n > 0) p.listGetStruct(0);
    if (p.pwords === 0) return;
    for (let i = 0; i < n; i++) {
      // Element pointers are read at the list's own level, as C++ reads them.
      const el = Ptr.struct(p.msg, p.seg, p.word + i * p.stepWords, p.dwords, p.pwords, p.depth);
      for (let k = 0; k < p.pwords; k++) countTarget(el.getP(k, "copy"), counter, canonical);
    }
    return;
  }
  if (p.esize === ElemSize.Pointer) {
    for (let i = 0; i < n; i++) countTarget(p.listGetP(i, "copy"), counter, canonical);
  }
}

/** Words C++ counts for the read object `p` itself. */
function ownWords(p: Ptr): number {
  if (p.kind === PtrKind.Struct) return p.dwords + p.pwords;
  if (p.kind !== PtrKind.List) return 0;
  if (p.esize === ElemSize.Composite) return p.count * p.stepWords + 1;
  return Math.ceil((p.count * listStepBits(p.esize)) / 64);
}

function countTarget(p: Ptr, counter: SizeCounter, canonical = false): void {
  if (p.kind === PtrKind.Cap) {
    if (canonical) throw new CapnpError("CANONICAL", CANONICAL_CAP);
    counter.caps++;
    return;
  }
  counter.words += ownWords(p);
  countChildren(p, counter, canonical);
}

/** Run `walk` with the copy path's extra charges collected aside, as `totalSize` does not make them. */
function sizeWalk(m: Message, walk: () => void): void {
  const saved = m.deferredCopyWords;
  const recovering = sizeWalkState.recovering;
  m.deferredCopyWords = 0;
  sizeWalkState.recovering = m.onRecoverable !== undefined;
  try {
    walk();
  } finally {
    m.deferredCopyWords = saved;
    sizeWalkState.recovering = recovering;
  }
}

const TRAVERSAL_MSG = "Exceeded message traversal limit.  See capnp::ReaderOptions.";
const NO_ROOT =
  "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.";
const ROOT_OOB =
  "expected WireHelpers::boundsCheck(segment, location, POINTER_SIZE_IN_WORDS); Root location out-of-bounds.";

/**
 * `getRoot<AnyPointer>().targetSize()` with `onRecoverable` set. A missing
 * root word or no budget for it is recorded and counts nothing, as
 * `getRootInternal` does. `PointerReader::getRoot` throws when the budget
 * ends at its second charge: its recovery block does not leave the check.
 */
function recoveringRootTarget(m: Message, counter: SizeCounter): void {
  if (m.segmentCount === 0 || m.segWords(0) === 0) {
    m.recover(NO_ROOT, "capnp/message.c++:99");
    return;
  }
  if (m.traversalLeft < 1) {
    m.recover(TRAVERSAL_MSG, "capnp/arena.c++:153");
    m.recover(NO_ROOT, "capnp/message.c++:99");
    return;
  }
  if (m.traversalLeft < 2) {
    m.traversalLeft -= 1;
    m.recover(TRAVERSAL_MSG, "capnp/arena.c++:153");
    throw new CapnpError("TRAVERSAL", ROOT_OOB);
  }
  countTarget(m.root("copy"), counter);
}

/**
 * C++ `AnyStruct::Reader::totalSize()` for a struct and
 * `AnyList::Reader::totalSize()` for a list: the words of the object and of
 * everything it points to, and the capabilities it reaches. The walk charges
 * the message's traversal budget and then gives the counted words back. A
 * null pointer counts nothing. With `onRecoverable` set, a malformed pointer
 * below `value` is recorded and counts nothing, as in C++.
 */
export function totalSize(value: Ptr): MessageSize {
  if (value.kind === PtrKind.Null) return { wordCount: 0, capCount: 0 };
  if (value.kind !== PtrKind.Struct && value.kind !== PtrKind.List) {
    throw new CapnpError("KIND", "totalSize needs a struct or a list");
  }
  const counter: SizeCounter = { words: ownWords(value), caps: 0 };
  const m = value.msg;
  sizeWalk(m, () => countChildren(value, counter));
  m.traversalLeft += counter.words;
  return { wordCount: counter.words, capCount: counter.caps };
}

/**
 * C++ `AnyPointer::Reader::targetSize()`: the size of what a pointer points
 * to. `targetSize(message)` reads the root pointer, as
 * `getRoot<AnyPointer>().targetSize()` does. `targetSize(struct, index)` reads
 * pointer field `index` of a struct (a field past the pointer section counts
 * nothing), and `targetSize(list, index)` reads element `index` of a pointer
 * list. The walk charges the message's traversal budget and, unlike
 * `totalSize`, gives nothing back.
 */
export function targetSize(message: Message): MessageSize;
export function targetSize(parent: Ptr, index: number): MessageSize;
export function targetSize(source: Message | Ptr, index?: number): MessageSize {
  const counter: SizeCounter = { words: 0, caps: 0 };
  if (source instanceof Message) {
    sizeWalk(source, () =>
      source.onRecoverable ? recoveringRootTarget(source, counter) : countTarget(source.root("copy"), counter),
    );
    return { wordCount: counter.words, capCount: counter.caps };
  }
  if (typeof index !== "number" || !Number.isInteger(index)) {
    throw new CapnpError("ARG", "targetSize needs an integer pointer index");
  }
  const parent = source;
  if (parent.kind === PtrKind.Null) return { wordCount: 0, capCount: 0 };
  if (parent.kind === PtrKind.Struct) {
    if (index < 0 || index >= parent.pwords) return { wordCount: 0, capCount: 0 };
    sizeWalk(parent.msg, () => countTarget(parent.getP(index, "copy"), counter));
  } else if (parent.kind === PtrKind.List && parent.esize === ElemSize.Pointer) {
    sizeWalk(parent.msg, () => countTarget(parent.listGetP(index, "copy"), counter));
  } else {
    throw new CapnpError("KIND", "targetSize needs a struct or a pointer list");
  }
  return { wordCount: counter.words, capCount: counter.caps };
}

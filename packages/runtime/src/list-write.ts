/**
 * Opening a list for writing, shared by the dynamic API and `ListBuilder`.
 *
 * These are the checks of C++ `getWritableListPointer` and the struct list
 * upgrade of `getWritableStructListPointer`. Not exported from the package.
 */

import { BuilderPointer, type MessageBuilder, type Orphan } from "./builder.ts";
import { CapnpError, ElemSize, PtrKind, WORD_BYTES, WireKind, compositeContentWords, listStepBits } from "./kinds.ts";
import { wpCompositeElementCount, wpMakeFar, wpMakeList, wpMakeStruct } from "./pointer.ts";
import { zeroObject } from "./zero-object.ts";
import { Message } from "./message.ts";

/** A reader over the words written so far, with the builder's capabilities. */
export function builderMessageView(builder: MessageBuilder): Message {
  const msg = Message.fromSegments(
    builder.segs.map((s) => ({
      data: s.data.subarray(0, s.words * WORD_BYTES),
      words: s.words,
    })),
    {
      traversalWords: 1_073_741_824,
      depthLimit: 256,
    },
  );
  msg.capSlots = builder.capSlots; // the builder's own cap table
  return msg;
}

const LIST_NOT_WRITABLE = "Schema mismatch: Existing list value is incompatible with expected type.";

/**
 * C++ `getWritableListPointer` (or `getWritableStructListPointer` for a list
 * of structs) refuses an existing struct or capability pointer before it
 * reads or rewrites anything.
 */
export function assertWritableListKind(resolved: Orphan, isStructList: boolean): void {
  if (resolved.kind !== PtrKind.Struct && resolved.kind !== PtrKind.Cap) return;
  const wireKind = resolved.kind === PtrKind.Cap ? WireKind.Cap : WireKind.Struct;
  throw new CapnpError(
    "KIND",
    isStructList
      ? `expected oldRef->kind() == WirePointer::LIST [${wireKind} == 1]; Schema mismatch: Called getList{Field,Element}() but existing pointer is not a list.`
      : `expected ref->kind() == WirePointer::LIST [${wireKind} == 1]; Schema mismatch: Called getWritableListPointer() but existing pointer is not a list.`,
  );
}

/**
 * C++ `getWritableListPointer` checks for an existing struct list opened as a
 * list whose elements have `bits` data bits and `pointers` pointers.
 */
export function assertWritableStructListShape(
  bits: number,
  pointers: number,
  isBool: boolean,
  dataWords: number,
  pointerWords: number,
): void {
  if (isBool) {
    throw new CapnpError(
      "SCHEMA",
      "Schema mismatch: Found struct list where bit list was expected; upgrading boolean lists to structs is no longer supported.",
    );
  }
  if (bits > 0 && dataWords < 1) {
    throw new CapnpError("SCHEMA", `expected dataSize >= ONE * WORDS [${dataWords} >= 1]; ${LIST_NOT_WRITABLE}`);
  }
  if (pointers > 0 && pointerWords < 1) {
    throw new CapnpError("SCHEMA", `expected pointerCount >= ONE * POINTERS [${pointerWords} >= 1]; ${LIST_NOT_WRITABLE}`);
  }
}

/**
 * C++ `getWritableListPointer` checks for an existing list of `esize` opened
 * as a list whose elements have `bits` data bits and `pointers` pointers.
 */
export function assertWritablePrimitiveListShape(
  bits: number,
  pointers: number,
  isBool: boolean,
  esize: number,
): void {
  if (isBool) {
    if (esize !== ElemSize.Bit) {
      throw new CapnpError(
        "SCHEMA",
        "expected oldSize == ElementSize::BIT [(can't stringify) == (can't stringify)]; Schema mismatch: Found non-bit list where bit list was expected.",
      );
    }
    return;
  }
  if (esize === ElemSize.Bit) {
    throw new CapnpError(
      "SCHEMA",
      "expected oldSize != ElementSize::BIT [(can't stringify) != (can't stringify)]; Schema mismatch: Found bit list where non-bit list was expected.",
    );
  }
  const dataSize = esize === ElemSize.Pointer ? 0 : listStepBits(esize);
  const pointerCount = esize === ElemSize.Pointer ? 1 : 0;
  if (dataSize < bits) {
    throw new CapnpError(
      "SCHEMA",
      `expected dataSize >= dataBitsPerElement(elementSize) * ELEMENTS [${dataSize} >= ${bits}]; ${LIST_NOT_WRITABLE}`,
    );
  }
  if (pointerCount < pointers) {
    throw new CapnpError(
      "SCHEMA",
      `expected pointerCount >= pointersPerElement(elementSize) * ELEMENTS [${pointerCount} >= ${pointers}]; ${LIST_NOT_WRITABLE}`,
    );
  }
}

/** Tag word of a composite list and the shape it records. */
export interface CompositeAt {
  seg: number;
  /** Word of the tag; the first element follows it. */
  tag: number;
  count: number;
  dwords: number;
  pwords: number;
}

/**
 * Allocate a composite list of `count` elements and point `slot` at it.
 * `cppPlace` allocates where C++ would for an upgrade and leaves the old body
 * for the caller to copy and then clear.
 */
export function allocCompositeAtSlot(
  builder: MessageBuilder,
  slot: BuilderPointer,
  count: number,
  dw: number,
  pw: number,
  cppPlace = false,
  reserved?: ReturnType<MessageBuilder["allocLikeCpp"]>,
): CompositeAt {
  if (!cppPlace) zeroObject(builder, slot.seg, slot.word);
  const step = dw + pw;
  const contentWords = compositeContentWords(count, step);
  let tagSeg: number;
  let tagWord: number;
  if (cppPlace) {
    const alloc = reserved ?? builder.allocLikeCpp(slot.seg, 1 + contentWords);
    tagSeg = alloc.seg;
    tagWord = alloc.word;
    if (alloc.pad) {
      const off = tagWord - alloc.pad.word - 1;
      builder.storeW(
        alloc.pad.seg,
        alloc.pad.word,
        wpMakeList(off, ElemSize.Composite, contentWords),
      );
      builder.storeW(
        slot.seg,
        slot.word,
        wpMakeFar(false, alloc.pad.word, alloc.pad.seg),
      );
    } else {
      builder.writeListPtr(
        slot.seg,
        slot.word,
        tagSeg,
        tagWord,
        ElemSize.Composite,
        contentWords,
      );
    }
  } else {
    ({ seg: tagSeg, word: tagWord } = builder.allocWords(1 + contentWords));
    builder.writeListPtr(
      slot.seg,
      slot.word,
      tagSeg,
      tagWord,
      ElemSize.Composite,
      contentWords,
    );
  }
  builder.storeW(tagSeg, tagWord, wpMakeStruct(count | 0, dw, pw));
  return { seg: tagSeg, tag: tagWord, count, dwords: dw, pwords: pw };
}

/**
 * Check the upgraded size and reserve its words. Both can throw. The caller
 * clears the old pointer only after this returns, so a throw leaves that word.
 */
function reserveUpgradedList(
  builder: MessageBuilder,
  slotSeg: number,
  count: number,
  dw: number,
  pw: number,
): ReturnType<MessageBuilder["allocLikeCpp"]> {
  const words = compositeContentWords(count, dw + pw);
  return builder.allocLikeCpp(slotSeg, 1 + words);
}

/**
 * C++ `getWritableStructListPointer` on the list `resolved` that `slot`
 * points to, for elements of at least `wantDw` data and `wantPw` pointer
 * words. Returns null when the list is a composite list that is big enough
 * and is kept. Otherwise it copies the list into an upgraded composite list.
 */
export function upgradeStructListAt(
  builder: MessageBuilder,
  slot: BuilderPointer,
  resolved: Orphan,
  wantDw: number,
  wantPw: number,
): CompositeAt | null {
  assertWritableListKind(resolved, true);

  if (resolved.esize === ElemSize.Composite) {
    const tag = builder.loadW(resolved.seg, resolved.word);
    const nelem = wpCompositeElementCount(tag);
    const dw = Number((tag >> 32n) & 0xffffn);
    const pw = Number((tag >> 48n) & 0xffffn);
    if (dw >= wantDw && pw >= wantPw) {
      return null;
    }

    const newDw = Math.max(dw, wantDw);
    const newPw = Math.max(pw, wantPw);
    const reserved = reserveUpgradedList(builder, slot.seg, nelem, newDw, newPw);
    const oldPtr = builder.loadW(slot.seg, slot.word);
    const oldOrphan = builder.disown(slot);
    const lb = allocCompositeAtSlot(builder, slot, nelem, newDw, newPw, true, reserved);
    const first = lb.tag + 1;
    const oldStep = dw + pw;
    const newStep = newDw + newPw;
    const dstSeg = builder.segBytes(lb.seg);
    const srcSeg = builder.segBytes(oldOrphan.seg);
    for (let i = 0; i < nelem; i++) {
      const srcElWord = oldOrphan.word + 1 + i * oldStep;
      const dstElWord = first + i * newStep;
      if (dw > 0) {
        dstSeg.set(
          srcSeg.subarray(srcElWord * WORD_BYTES, (srcElWord + dw) * WORD_BYTES),
          dstElWord * WORD_BYTES,
        );
      }
      for (let k = 0; k < pw; k++) {
        transferUpgradedPointer(
          builder,
          lb.seg,
          dstElWord + newDw + k,
          oldOrphan.seg,
          srcElWord + dw + k,
        );
      }
    }
    clearOldList(builder, slot, oldPtr);
    oldOrphan.consume();
    return lb;
  }

  if (resolved.esize === ElemSize.Bit) {
    throw new CapnpError(
      "SCHEMA",
      "expected oldSize != ElementSize::BIT [(can't stringify) != (can't stringify)]; Schema mismatch: Found bit list where struct list was expected; upgrading boolean lists to structs is no longer supported.",
    );
  }

  const elemBytes =
    resolved.esize === ElemSize.Byte
      ? 1
      : resolved.esize === ElemSize.TwoBytes
        ? 2
        : resolved.esize === ElemSize.FourBytes
          ? 4
          : resolved.esize === ElemSize.EightBytes
            ? 8
            : 0;
  const nelem = resolved.count;
  const newDw = Math.max(wantDw, elemBytes > 0 ? 1 : 0);
  const newPw = Math.max(
    wantPw,
    resolved.esize === ElemSize.Pointer ? 1 : 0,
  );
  const reserved = reserveUpgradedList(builder, slot.seg, nelem, newDw, newPw);
  const oldPtr = builder.loadW(slot.seg, slot.word);
  const oldOrphan = builder.disown(slot);
  const lb = allocCompositeAtSlot(builder, slot, nelem, newDw, newPw, true, reserved);
  const first = lb.tag + 1;
  const newStep = newDw + newPw;
  if (resolved.esize === ElemSize.Pointer) {
    for (let i = 0; i < nelem; i++) {
      transferUpgradedPointer(
        builder,
        lb.seg,
        first + i * newStep + newDw,
        oldOrphan.seg,
        oldOrphan.word + i,
      );
    }
  } else if (elemBytes > 0) {
    const srcSeg = builder.segBytes(oldOrphan.seg);
    const dstSeg = builder.segBytes(lb.seg);
    for (let i = 0; i < nelem; i++) {
      const srcOff = oldOrphan.word * WORD_BYTES + i * elemBytes;
      const dstOff = (first + i * newStep) * WORD_BYTES;
      dstSeg.set(srcSeg.subarray(srcOff, srcOff + elemBytes), dstOff);
    }
  }
  clearOldList(builder, slot, oldPtr);
  oldOrphan.consume();
  return lb;
}

/** Zero the list that was copied away. zeroObject follows the old pointer. */
function clearOldList(builder: MessageBuilder, slot: BuilderPointer, oldPtr: bigint): void {
  const kept = builder.loadW(slot.seg, slot.word);
  builder.storeW(slot.seg, slot.word, oldPtr);
  zeroObject(builder, slot.seg, slot.word);
  builder.storeW(slot.seg, slot.word, kept);
}

/**
 * Move one element pointer the way `transferPointer` does. A far pointer is
 * copied as-is. A near pointer that changes segment gets a landing pad only
 * when the source segment still has capacity, otherwise a double-far pad.
 */
function transferUpgradedPointer(
  builder: MessageBuilder,
  dstSeg: number,
  dstWord: number,
  srcSeg: number,
  srcWord: number,
): void {
  const w = builder.loadW(srcSeg, srcWord);
  const orphan = builder.disown(new BuilderPointer(builder, srcSeg, srcWord));
  const kind = Number(w & 3n);
  if (w === 0n || (kind !== WireKind.Struct && kind !== WireKind.List)) {
    builder.storeW(dstSeg, dstWord, w);
    orphan.consume();
    return;
  }
  if (dstSeg === srcSeg) {
    builder.adopt(new BuilderPointer(builder, dstSeg, dstWord), orphan);
    return;
  }
  const padWord = builder.allocWithin(srcSeg, 1);
  if (padWord !== null) {
    const off = orphan.word - padWord - 1;
    builder.storeW(
      srcSeg,
      padWord,
      orphan.kind === PtrKind.Struct
        ? wpMakeStruct(off, orphan.dwords, orphan.pwords)
        : wpMakeList(off, orphan.esize, orphan.count),
    );
    builder.storeW(dstSeg, dstWord, wpMakeFar(false, padWord, srcSeg));
    orphan.consume();
    return;
  }
  const pad = builder.allocArena(2);
  builder.storeW(pad.seg, pad.word, wpMakeFar(false, orphan.word, orphan.seg));
  builder.storeW(
    pad.seg,
    pad.word + 1,
    orphan.kind === PtrKind.Struct
      ? wpMakeStruct(0, orphan.dwords, orphan.pwords)
      : wpMakeList(0, orphan.esize, orphan.count),
  );
  builder.storeW(dstSeg, dstWord, wpMakeFar(true, pad.word, pad.seg));
  orphan.consume();
}

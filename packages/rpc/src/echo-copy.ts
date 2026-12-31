/**
 * Copy a message the way C++ 1.6.1 answers an unknown RPC message.
 *
 * `handleMessage`'s default calls `totalSize` (which unreads the actual
 * size) and then `setUnimplemented` (which copies, charging the source
 * again). One walk does both: the first charge is `totalSize`'s
 * bounds check, and the recorded steps are the copy's second charge.
 * A composite list's claimed word count stays charged where the actual
 * size is what gets unread, so a hostile tag fails the traversal limit
 * once, the way the two C++ passes do together.
 *
 * Nesting matches `totalSize` / `setListPointer`: a composite element's
 * pointers are read at the nesting left after the list, not one level
 * deeper. Objects that do not fit the pointer's segment are allocated
 * with the landing pad in front, as `WireHelpers::allocate` does.
 */
import {
  CapnpError,
  ElemSize,
  WORD_BYTES,
  WireKind,
  clearTrailingListBits,
  listStepBits,
  nonStructPointerMessage,
  wpCompositeElementCount,
  wpFarOff,
  wpFarSeg,
  wpFarTwo,
  wpKind,
  wpListCount,
  wpListEsize,
  wpMakeFar,
  wpMakeList,
  wpMakeStruct,
  wpOffset,
  wpStructDwords,
  wpStructPwords,
  type BuilderPointer,
  type Message,
  type MessageBuilder,
} from "@haozeke/capnp";

const DEEP = "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.";
const DEEP_ROOT =
  "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";
const CAP = "Message contained invalid capability pointer.";
const TRAVERSAL = "Exceeded message traversal limit.  See capnp::ReaderOptions.";
const OOB =
  "This usually indicates that the input data was corrupted, used a different encoding " +
  "than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin " +
  "with. Note that this error is NOT due to a schema mismatch; the input is invalid " +
  "regardless of schema.";

type Step = number | "cap";

interface Landed {
  seg: number;
  word: number;
  tag: bigint;
}

/**
 * Copy `src`'s root struct into `slot`. Throws the C++ read error when the
 * copy is not one `setUnimplemented` would send.
 */
export function echoCopy(src: Message, builder: MessageBuilder, slot: BuilderPointer): void {
  const left = { n: src.traversalLeft };
  const steps: Step[] = [];
  const charge = (words: number): void => {
    if (words > left.n) throw new CapnpError("TRAVERSAL", TRAVERSAL);
    left.n -= words;
  };
  const read = (seg: number, word: number): bigint => {
    const s = src.segs[seg];
    if (!s || word < 0 || word >= s.words) {
      throw new CapnpError("BOUNDS", `Message contained out-of-bounds struct pointer. ${OOB}`);
    }
    return src.readWord(seg, word);
  };
  const bounded = (seg: number, start: number, size: number): boolean => {
    const s = src.segs[seg];
    if (!s || start < 0 || size < 0) return false;
    return BigInt(start) + BigInt(size) <= BigInt(s.words);
  };
  const requireBounds = (ok: boolean, what: string): void => {
    if (!ok) throw new CapnpError("BOUNDS", what);
  };

  // `SegmentReader::checkOffset`: a target outside the segment becomes its end.
  const target = (seg: number, from: number, offset: number): number => {
    const t = from + offset;
    const words = src.segs[seg]!.words;
    return t >= 0 && t <= words ? t : words;
  };

  const land = (seg: number, word: number, w: bigint, again: boolean): Landed => {
    if (wpKind(w) !== WireKind.Far) {
      return { seg, word: target(seg, word + 1, wpOffset(w)), tag: w };
    }
    const tseg = wpFarSeg(w);
    const toff = wpFarOff(w);
    const padWords = wpFarTwo(w) ? 2 : 1;
    const segOk = tseg >= 0 && tseg < src.segs.length && src.segs[tseg]!.words > 0;
    if (!segOk) {
      throw new CapnpError(
        "SEGMENT",
        "expected segment != nullptr [0 != nullptr]; Message contains far pointer to unknown segment.",
      );
    }
    requireBounds(
      bounded(tseg, toff, padWords),
      `expected boundsCheck(segment, ptr, padWords); Message contains out-of-bounds far pointer. ${OOB}`,
    );
    charge(padWords);
    if (again) steps.push(padWords);
    if (!wpFarTwo(w)) {
      const pad = read(tseg, toff);
      if (wpKind(pad) === WireKind.Far) return { seg: tseg, word: toff, tag: pad };
      return { seg: tseg, word: target(tseg, toff + 1, wpOffset(pad)), tag: pad };
    }
    const pad = read(tseg, toff);
    const tag = read(tseg, toff + 1);
    const cseg = wpFarSeg(pad);
    if (cseg < 0 || cseg >= src.segs.length || src.segs[cseg]!.words === 0) {
      throw new CapnpError(
        "SEGMENT",
        "expected newSegment != nullptr [0 != nullptr]; Message contains double-far pointer to unknown segment.",
      );
    }
    if (wpKind(pad) !== WireKind.Far) {
      throw new CapnpError(
        "KIND",
        `expected pad->kind() == WirePointer::FAR [${wpKind(pad)} == 2]; Second word of double-far pad must be far pointer.`,
      );
    }
    return { seg: cseg, word: target(cseg, 0, wpFarOff(pad)), tag };
  };

  const emit = (
    slotSeg: number,
    slotWord: number,
    body: { seg: number; word: number; pad: { seg: number; word: number } | null },
    at: (off: number) => bigint,
  ): void => {
    if (body.pad) {
      builder.storeW(body.pad.seg, body.pad.word, at(0));
      builder.storeW(slotSeg, slotWord, wpMakeFar(false, body.pad.word, body.pad.seg));
      return;
    }
    builder.storeW(slotSeg, slotWord, at(body.word - slotWord - 1));
  };

  const copyPointer = (seg: number, word: number, nesting: number, slotSeg: number, slotWord: number): number => {
    const w = read(seg, word);
    if (w === 0n) {
      builder.storeW(slotSeg, slotWord, 0n);
      return 0;
    }
    if (nesting <= 0) throw new CapnpError("DEPTH", DEEP);
    const landed = land(seg, word, w, true);
    const kind = wpKind(landed.tag);
    if (kind === WireKind.Struct) return copyStruct(landed, nesting - 1, slotSeg, slotWord, true);
    if (kind === WireKind.List) return copyList(landed, nesting - 1, slotSeg, slotWord);
    if (kind === WireKind.Far) throw new CapnpError("KIND", "Unexpected FAR pointer.");
    if (kind === WireKind.Cap && (landed.tag & 0xffffffffn) === 3n) {
      steps.push("cap");
      return 0;
    }
    throw new CapnpError("KIND", "Unknown pointer type.");
  };

  const copyStruct = (
    landed: Landed,
    nesting: number,
    slotSeg: number,
    slotWord: number,
    copyCharge: boolean,
  ): number => {
    const dwords = wpStructDwords(landed.tag);
    const pwords = wpStructPwords(landed.tag);
    const size = dwords + pwords;
    requireBounds(
      bounded(landed.seg, landed.word, size),
      `expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. ${OOB}`,
    );
    charge(size);
    if (copyCharge && size > 0) steps.push(size);
    if (size === 0) {
      builder.storeW(slotSeg, slotWord, wpMakeStruct(-1, 0, 0));
      return 0;
    }
    const body = builder.allocLikeCpp(slotSeg, size);
    emit(slotSeg, slotWord, body, (off) => wpMakeStruct(off, dwords, pwords));
    if (dwords > 0) {
      const dst = builder.segBytes(body.seg);
      const srcSeg = src.segs[landed.seg]!.data;
      dst.set(
        srcSeg.subarray(landed.word * WORD_BYTES, (landed.word + dwords) * WORD_BYTES),
        body.word * WORD_BYTES,
      );
    }
    let actual = size;
    for (let j = 0; j < pwords; j++) {
      actual += copyPointer(landed.seg, landed.word + dwords + j, nesting, body.seg, body.word + dwords + j);
    }
    return actual;
  };

  const copyList = (landed: Landed, nesting: number, slotSeg: number, slotWord: number): number => {
    const esize = wpListEsize(landed.tag);
    const count = wpListCount(landed.tag);
    if (esize === ElemSize.Composite) {
      const content = count;
      const claim = content + 1;
      requireBounds(
        bounded(landed.seg, landed.word, claim),
        `expected boundsCheck(segment, ptr, wordCount + POINTER_SIZE_IN_WORDS); Message contained out-of-bounds list pointer. ${OOB}`,
      );
      charge(claim);
      steps.push(claim);
      const tag = read(landed.seg, landed.word);
      if (wpKind(tag) !== WireKind.Struct) {
        throw new CapnpError(
          "KIND",
          `expected elementTag->kind() == WirePointer::STRUCT [${wpKind(tag)} == 0]; Don't know how to handle non-STRUCT inline composite.`,
        );
      }
      const n = wpCompositeElementCount(tag);
      const dwords = wpStructDwords(tag);
      const pwords = wpStructPwords(tag);
      const step = dwords + pwords;
      const actualSize = BigInt(n) * BigInt(step);
      if (actualSize > BigInt(content)) {
        throw new CapnpError(
          "BOUNDS",
          `expected actualSize <= wordCount [${actualSize} <= ${content}]; Struct list pointer's elements overran size. ${OOB}`,
        );
      }
      const words = Number(actualSize);
      // A zero-size element carries no words. The copy still charges one per element.
      if (step === 0) steps.push(n);
      const body = builder.allocLikeCpp(slotSeg, words + 1);
      emit(slotSeg, slotWord, body, (off) => wpMakeList(off, ElemSize.Composite, words));
      builder.storeW(body.seg, body.word, wpMakeStruct(n, dwords, pwords));
      let actual = words + 1;
      if (step === 0) return actual;
      if (pwords === 0) {
        if (words > 0) {
          builder.segBytes(body.seg).set(
            src.segs[landed.seg]!.data.subarray(
              (landed.word + 1) * WORD_BYTES,
              (landed.word + 1 + words) * WORD_BYTES,
            ),
            (body.word + 1) * WORD_BYTES,
          );
        }
        return actual;
      }
      for (let i = 0; i < n; i++) {
        const srcWord = landed.word + 1 + i * step;
        const dstWord = body.word + 1 + i * step;
        if (dwords > 0) {
          builder.segBytes(body.seg).set(
            src.segs[landed.seg]!.data.subarray(srcWord * WORD_BYTES, (srcWord + dwords) * WORD_BYTES),
            dstWord * WORD_BYTES,
          );
        }
        for (let j = 0; j < pwords; j++) {
          actual += copyPointer(landed.seg, srcWord + dwords + j, nesting, body.seg, dstWord + dwords + j);
        }
      }
      return actual;
    }

    if (esize === ElemSize.Void) {
      steps.push(count);
      const body = builder.allocLikeCpp(slotSeg, 0);
      emit(slotSeg, slotWord, body, (off) => wpMakeList(off, esize, count));
      return 0;
    }

    if (esize === ElemSize.Pointer) {
      requireBounds(
        count === 0 || bounded(landed.seg, landed.word, count),
        `expected boundsCheck(segment, ptr, count * WORDS_PER_POINTER); Message contained out-of-bounds list pointer. ${OOB}`,
      );
      if (count > 0) {
        charge(count);
        steps.push(count);
      }
      const body = builder.allocLikeCpp(slotSeg, count);
      emit(slotSeg, slotWord, body, (off) => wpMakeList(off, esize, count));
      let actual = count;
      for (let i = 0; i < count; i++) {
        actual += copyPointer(landed.seg, landed.word + i, nesting, body.seg, body.word + i);
      }
      return actual;
    }

    const bits = listStepBits(esize);
    if (bits < 0) throw new CapnpError("KIND", "Unknown pointer type.");
    const words = bits <= 0 || count <= 0 ? 0 : Number((BigInt(count) * BigInt(bits) + 63n) / 64n);
    requireBounds(
      words === 0 || bounded(landed.seg, landed.word, words),
      `expected boundsCheck(segment, ptr, totalWords); Message contained out-of-bounds list pointer. ${OOB}`,
    );
    if (words > 0) {
      charge(words);
      steps.push(words);
    }
    const body = builder.allocLikeCpp(slotSeg, words);
    if (words > 0) {
      const nbytes = Number((BigInt(count) * BigInt(bits) + 7n) / 8n);
      const dst = builder.segBytes(body.seg);
      dst.set(
        src.segs[landed.seg]!.data.subarray(landed.word * WORD_BYTES, landed.word * WORD_BYTES + nbytes),
        body.word * WORD_BYTES,
      );
      clearTrailingListBits(dst, body.word * WORD_BYTES, count, bits);
    }
    emit(slotSeg, slotWord, body, (off) => wpMakeList(off, esize, count));
    return words;
  };

  if (src.segs.length === 0 || src.segs[0]!.words < 1) {
    throw new CapnpError(
      "FRAMING",
      "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.",
    );
  }
  charge(2);
  const root = read(0, 0);
  let actual = 0;
  if (root !== 0n) {
    if (src.depthLimit <= 0) throw new CapnpError("DEPTH", DEEP_ROOT);
    const landed = land(0, 0, root, false);
    if (wpKind(landed.tag) !== WireKind.Struct) {
      throw new CapnpError("KIND", nonStructPointerMessage(wpKind(landed.tag)));
    }
    actual = copyStruct(landed, src.depthLimit - 1, slot.seg, slot.word, false);
  } else {
    builder.storeW(slot.seg, slot.word, wpMakeStruct(-1, 0, 0));
  }
  left.n += actual;
  for (const step of steps) {
    if (step === "cap") throw new CapnpError("KIND", CAP);
    charge(step);
  }
}

/**
 * Messages that are built twice: here with MessageBuilder, and by c-capnproto
 * with the commands that interop/c_twin.c reads.
 *
 * interop/c_twin.ts compares the two builders live. The test
 * packages/runtime/test/c-twin.test.ts compares this one with the answers of
 * c-capnproto that are stored in interop/golden/c_twin.txt.
 */
import {
  ElemSize,
  Message,
  MessageBuilder,
  PtrKind,
  StructBuilder,
  canonicalize,
  listStepBits,
  pack,
  type Ptr,
} from "../packages/runtime/src/index.ts";

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

/** The three forms of one message, in hex. The canonical one has no segment table. */
export interface Forms {
  readonly framed: string;
  readonly packed: string;
  readonly canonical: string;
}

/** One answer of interop/c_twin.c: the three forms with a space between them. */
export function parseForms(answer: string): Forms {
  const [framed, packed, canonical] = answer.split(" ");
  if (!framed || !packed || !canonical) throw new Error(`not the forms of a message: ${answer}`);
  return { framed, packed, canonical };
}

/** One message, built with MessageBuilder and written down as commands for C. */
export class Twin {
  readonly builder: MessageBuilder;
  private readonly commands: string[];
  private objects = 0;

  /** Every segment holds at least `words` words. 0 keeps the default of each side. */
  constructor(words = 0) {
    this.builder = new MessageBuilder(
      words === 0 ? {} : { firstWords: words, fixedSegmentGrowth: true },
    );
    this.commands = [`m ${words}`];
  }

  root(dwords: number, pwords: number): TwinStruct {
    const id = this.number(1);
    this.command("s", id, -1, 0, dwords, pwords);
    return new TwinStruct(this, id, this.builder.initRoot(dwords, pwords));
  }

  /** The commands for interop/c_twin.c. */
  get script(): string {
    return `${this.commands.join("\n")}\n.\n`;
  }

  forms(): Forms {
    const framed = this.builder.toFlat();
    return {
      framed: toHex(framed),
      packed: toHex(pack(framed)),
      canonical: toHex(canonicalize(Message.fromFlat(framed))),
    };
  }

  /** The first of `count` new object numbers. @internal */
  number(count: number): number {
    const first = this.objects;
    this.objects += count;
    return first;
  }

  /** @internal */
  command(...parts: (string | number | bigint)[]): void {
    this.commands.push(parts.join(" "));
  }
}

/** A struct, an element of a struct list, or the slots of a list of pointers. */
export class TwinStruct {
  private readonly twin: Twin;
  private readonly id: number;
  private readonly body: StructBuilder;

  constructor(twin: Twin, id: number, body: StructBuilder) {
    this.twin = twin;
    this.id = id;
    this.body = body;
  }

  get dwords(): number {
    return this.body.dwords;
  }

  get pwords(): number {
    return this.body.pwords;
  }

  u8(offset: number, value: number): void {
    this.twin.command("w", this.id, offset, 1, value);
    this.body.setU8(offset, value);
  }

  u16(offset: number, value: number): void {
    this.twin.command("w", this.id, offset, 2, value);
    this.body.setU16(offset, value);
  }

  u32(offset: number, value: number): void {
    this.twin.command("w", this.id, offset, 4, value);
    this.body.setU32(offset, value);
  }

  u64(offset: number, value: bigint): void {
    this.twin.command("w", this.id, offset, 8, value);
    this.body.setU64(offset, value);
  }

  bit(offset: number, value: boolean): void {
    this.twin.command("b", this.id, offset, value ? 1 : 0);
    this.body.setBool(offset, value);
  }

  struct(slot: number, dwords: number, pwords: number): TwinStruct {
    const id = this.twin.number(1);
    this.twin.command("s", id, this.id, slot, dwords, pwords);
    return new TwinStruct(this.twin, id, this.body.initStruct(slot, dwords, pwords));
  }

  /** `initList` and `capn_new_struct_list`: a list of structs for every size. */
  structList(slot: number, count: number, dwords: number, pwords: number): TwinStruct[] {
    const id = this.twin.number(1 + count);
    this.twin.command("c", id, this.id, slot, count, dwords, pwords);
    return this.elements(id, count, this.body.initList(slot, count, dwords, pwords));
  }

  /**
   * `capn_new_list` for the size of a struct. An element of one word without
   * pointers makes it a list of 8-byte integers, and an element without words
   * a list of void. Both are valid encodings of a list of structs.
   */
  listBySize(slot: number, count: number, dwords: number, pwords: number): TwinStruct[] {
    const id = this.twin.number(1 + count);
    this.twin.command("g", id, this.id, slot, count, dwords, pwords);
    if (pwords > 0 || dwords > 1) {
      return this.elements(id, count, this.body.initList(slot, count, dwords, pwords));
    }
    const size = dwords === 1 ? ElemSize.EightBytes : ElemSize.Void;
    const start = this.body.initPrimList(slot, size, count, 8 * dwords);
    const first = new StructBuilder(start.builder, start.seg, start.word, dwords, 0);
    return this.elements(id, count, first);
  }

  /** A list of pointers. Its slots are filled like those of a struct. */
  pointerList(slot: number, count: number): TwinStruct {
    const id = this.twin.number(1);
    this.twin.command("p", id, this.id, slot, count);
    const start = this.body.initPointerList(slot, count);
    const slots = new StructBuilder(start.builder, start.seg, start.word, 0, count);
    return new TwinStruct(this.twin, id, slots);
  }

  /** A list of void, bits or integers. */
  list(slot: number, size: ElemSize, values: readonly bigint[]): void {
    const id = this.twin.number(1);
    this.twin.command("l", id, this.id, slot, size, values.length);
    const bits = listStepBits(size);
    const bytes = new Uint8Array(Math.ceil((values.length * bits) / 8));
    for (const [index, value] of values.entries()) {
      if (bits === 0) break;
      this.twin.command("e", id, index, value);
      for (let bit = 0; bit < bits; bit++) {
        const at = index * bits + bit;
        if ((value >> BigInt(bit)) & 1n) bytes[at >> 3]! |= 1 << (at & 7);
      }
    }
    this.body.initPrimList(slot, size, values.length, bits / 8, bytes);
  }

  text(slot: number, value: string | Uint8Array): void {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    this.twin.command("t", this.id, slot, toHex(bytes) || "-");
    this.body.setTextBytes(slot, bytes);
  }

  data(slot: number, bytes: Uint8Array): void {
    this.twin.command("d", this.id, slot, toHex(bytes) || "-");
    this.body.setData(slot, bytes);
  }

  private elements(id: number, count: number, first: StructBuilder): TwinStruct[] {
    const made: TwinStruct[] = [];
    let body = first;
    for (let i = 0; i < count; i++) {
      made.push(new TwinStruct(this.twin, id + 1 + i, body));
      body = body.nextElement();
    }
    return made;
  }
}

/** An element of a list of integers, which has to read the same as a struct. */
function integerAt(list: Ptr, index: number): bigint {
  const struct = list.listGetStruct(index);
  let value: bigint;
  let field: bigint;
  switch (list.esize) {
    case ElemSize.Byte:
      value = BigInt(list.listGetU8(index));
      field = BigInt(struct.getU8(0));
      break;
    case ElemSize.TwoBytes:
      value = BigInt(list.listGetU16(index));
      field = BigInt(struct.getU16(0));
      break;
    case ElemSize.FourBytes:
      value = BigInt(list.listGetU32(index));
      field = BigInt(struct.getU32(0));
      break;
    default:
      value = list.listGetU64(index);
      field = struct.getU64(0);
  }
  if (value !== field) {
    throw new Error(`element ${index} is ${value}, and ${field} as a struct`);
  }
  return value;
}

/**
 * The content behind a pointer, written as interop/c_twin.c prints it: `-` for
 * null, `{data,pointer,...}` for a struct, and `[size count elements]` for a
 * list, where a list of structs names their two sizes after the count.
 */
export function contentOf(p: Ptr): string {
  if (p.kind === PtrKind.Null) return "-";
  if (p.kind === PtrKind.Struct) {
    const data = Uint8Array.from({ length: 8 * p.dwords }, (_, i) => p.getU8(i));
    let text = `{${toHex(data)}`;
    for (let i = 0; i < p.pwords; i++) text += `,${contentOf(p.getP(i))}`;
    return `${text}}`;
  }
  if (p.kind !== PtrKind.List) throw new Error(`a pointer of kind ${p.kind}`);

  const parts: (string | number | bigint)[] = [p.esize, p.count];
  if (p.esize === ElemSize.Composite) parts.push(p.dwords, p.pwords);
  for (let i = 0; i < p.count && p.esize !== ElemSize.Void; i++) {
    if (p.esize === ElemSize.Bit) parts.push(p.listGetBool(i) ? 1 : 0);
    else if (p.esize === ElemSize.Pointer) parts.push(contentOf(p.listGetP(i)));
    else if (p.esize === ElemSize.Composite) parts.push(contentOf(p.listGetStruct(i)));
    else parts.push(integerAt(p, i));
  }
  return `[${parts.join(" ")}]`;
}

/** What this runtime reads from a framed message in hex. */
export function readFrame(framed: string): string {
  return contentOf(Message.fromFlat(fromHex(framed)).root());
}

/**
 * struct Demo {
 *   id @0 :UInt32;
 *   name @1 :Text;
 *   items @2 :List(Item);
 *   struct Item { value @0 :UInt32; note @1 :Text; }
 * }
 */
function demo(twin: Twin): void {
  const root = twin.root(1, 2);
  root.u32(0, 42);
  root.text(0, "hi");
  const [first, second] = root.structList(1, 2, 1, 1);
  first!.u32(0, 100);
  second!.u32(0, 200);
}

function numbers(twin: Twin): void {
  const root = twin.root(4, 0);
  root.u8(0, 0xff);
  root.bit(8, true);
  root.bit(14, true);
  root.bit(14, false);
  root.bit(15, true);
  root.u16(2, 0x8001);
  root.u32(4, 0xdeadbeef);
  root.u64(8, 0x8000000000000001n);
  root.u64(16, 0xffffffffffffffffn);
  // The last word stays zero, so the canonical form drops it.
}

function lists(twin: Twin): void {
  const root = twin.root(0, 9);
  root.list(0, ElemSize.Void, [0n, 0n, 0n]);
  root.list(1, ElemSize.Bit, [1n, 0n, 1n, 1n, 0n, 0n, 0n, 0n, 1n, 1n]);
  root.list(2, ElemSize.Byte, [1n, 0x80n, 0xffn]);
  root.list(3, ElemSize.TwoBytes, [1n, 0x8000n, 0xffffn, 4n, 5n]);
  root.list(4, ElemSize.FourBytes, [1n, 0x80000000n, 0xffffffffn]);
  root.list(5, ElemSize.EightBytes, [1n, 1n << 63n]);
  const names = root.pointerList(6, 3);
  names.text(0, "one");
  names.text(2, "eight by");
  root.data(7, Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 0xff));
  // Slot 8 stays null.
}

/** Objects without words. A list of structs still has its tag word. */
function empty(twin: Twin): void {
  const root = twin.root(1, 9);
  root.text(0, "");
  root.data(1, new Uint8Array(0));
  root.struct(2, 0, 0);
  root.structList(3, 0, 1, 1);
  root.structList(4, 0, 0, 0);
  root.list(5, ElemSize.Void, []);
  root.list(6, ElemSize.Bit, []);
  root.list(7, ElemSize.EightBytes, []);
  root.pointerList(8, 0);
}

/** The order of the calls decides where an object goes, not the order of the slots. */
function nested(twin: Twin): void {
  const root = twin.root(1, 2);
  const child = root.struct(1, 2, 2);
  child.struct(1, 0, 1).text(0, "deep");
  const rows = root.pointerList(0, 3);
  rows.list(2, ElemSize.TwoBytes, [1n, 2n, 3n]);
  const cells = rows.structList(0, 2, 1, 1);
  cells[1]!.text(0, "second");
  cells[0]!.data(0, Uint8Array.of(1));
  child.text(0, "last");
  child.u64(8, 2n);
  root.u64(0, 1n);
  cells[1]!.u16(6, 3);
}

/** List(Item) with struct Item { value @0 :UInt64; }, as generated code writes it. */
function oneWordStructs(twin: Twin): void {
  const items = twin.root(0, 1).structList(0, 3, 1, 0);
  for (const [i, item] of items.entries()) item.u64(0, BigInt(100 * (i + 1)));
}

/** The same list as `capn_new_list(segment, 3, 8, 0)` writes it. */
function oneWordStructsBySize(twin: Twin): void {
  const items = twin.root(0, 1).listBySize(0, 3, 1, 0);
  for (const [i, item] of items.entries()) item.u64(0, BigInt(100 * (i + 1)));
}

function emptyStructs(twin: Twin): void {
  twin.root(0, 1).structList(0, 3, 0, 0);
}

function emptyStructsBySize(twin: Twin): void {
  twin.root(0, 1).listBySize(0, 3, 0, 0);
}

export const namedCases: Readonly<Record<string, (twin: Twin) => void>> = {
  demo,
  numbers,
  lists,
  empty,
  nested,
  "one-word-structs": oneWordStructs,
  "one-word-structs-by-size": oneWordStructsBySize,
  "empty-structs": emptyStructs,
  "empty-structs-by-size": emptyStructsBySize,
};

/** Pseudorandom numbers in [0, 1) from a 32-bit seed (mulberry32). */
function randomNumbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Words that hold every message of `buildRandom` in one segment. */
export const RANDOM_MESSAGE_WORDS = 2048;

/** Most objects of a random message. Two levels for each stay below the nesting limit. */
const RANDOM_OBJECTS = 28;

/**
 * A random message. One seed always gives the same calls, whatever the size of
 * the segments. The slots are filled in random order, some of them stay null,
 * and every eighth message holds one long run for the packed form.
 */
export function buildRandom(twin: Twin, seed: number): void {
  const random = randomNumbers(seed);
  const below = (limit: number): number => Math.floor(random() * limit);
  const byte = (): number => [0, 0, 0xff, below(256), below(256)][below(5)]!;
  const integer = (bytes: number): bigint => {
    let value = 0n;
    for (let i = 0; i < bytes; i++) value = (value << 8n) | BigInt(byte());
    return value;
  };
  // A run counter of the packed form ends at 255 words.
  let longRun = below(8) === 0;
  const blob = (): Uint8Array => {
    if (!longRun) return Uint8Array.from({ length: below(40) }, byte);
    longRun = false;
    return new Uint8Array(2040 + below(2100)).fill(below(2) === 0 ? 0 : 0xab);
  };

  const open: { at: TwinStruct; slot: number }[] = [];
  const enter = (at: TwinStruct): void => {
    for (let start = 0; start < 8 * at.dwords; start += 8) {
      switch (below(6)) {
        case 0:
          break;
        case 1:
          at.u64(start, integer(8));
          break;
        case 2:
          for (let i = 0; i < 8; i += 4) at.u32(start + i, Number(integer(4)));
          break;
        case 3:
          for (let i = 0; i < 8; i += 2) at.u16(start + i, Number(integer(2)));
          break;
        case 4:
          for (let i = 0; i < 8; i++) at.u8(start + i, byte());
          break;
        default:
          for (let i = below(20); i < 64; i += 1 + below(20)) {
            at.bit(8 * start + i, below(4) > 0);
          }
      }
    }
    for (let slot = 0; slot < at.pwords; slot++) open.push({ at, slot });
  };

  enter(twin.root(below(4), 1 + below(5)));
  for (let left = RANDOM_OBJECTS; left > 0 && open.length > 0; left--) {
    const { at, slot } = open.splice(below(open.length), 1)[0]!;
    switch (below(9)) {
      case 0:
        break;
      case 1:
      case 2:
        enter(at.struct(slot, below(4), below(5)));
        break;
      case 3:
        for (const element of at.structList(slot, below(6), below(3), below(3))) enter(element);
        break;
      case 4:
        for (const element of at.listBySize(slot, below(6), below(3), below(2))) enter(element);
        break;
      case 5:
        enter(at.pointerList(slot, below(6)));
        break;
      case 6: {
        const size = below(6) as ElemSize;
        const bytes = Math.ceil(listStepBits(size) / 8);
        const mask = size === ElemSize.Bit ? 1n : (1n << 64n) - 1n;
        const values = Array.from({ length: below(20) }, () => integer(bytes) & mask);
        at.list(slot, size, values);
        break;
      }
      case 7:
        at.text(slot, blob());
        break;
      default:
        at.data(slot, blob());
    }
  }
}

const GOLDEN_HEADER =
  "# What c-capnproto writes for the messages of interop/c_twin_cases.ts:\n" +
  "# name, framed, packed and canonical bytes. run_c_twin.sh --write renews it.\n";

export function formatGolden(forms: ReadonlyMap<string, Forms>): string {
  let text = GOLDEN_HEADER;
  for (const [name, form] of forms) {
    text += `${name} ${form.framed} ${form.packed} ${form.canonical}\n`;
  }
  return text;
}

export function parseGolden(text: string): Map<string, Forms> {
  const forms = new Map<string, Forms>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const end = line.indexOf(" ");
    forms.set(line.slice(0, end), parseForms(line.slice(end + 1)));
  }
  return forms;
}

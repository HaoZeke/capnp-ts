/**
 * Cap'n Proto runtime schema reflection (models capnp/schema.h + schema-loader.h).
 *
 * Loads compiled schema nodes or a framed CodeGeneratorRequest into an indexed
 * graph of Schema, StructSchema, EnumSchema, InterfaceSchema, ConstSchema,
 * AnnotationSchema, ListSchema, and Type handles with generic brand resolution.
 */

import { MessageBuilder, type StructBuilder } from "./builder.ts";
import { CapnpError, ElemSize, PtrKind, WORD_BYTES, assertCapnp } from "./kinds.ts";
import { Message, Ptr } from "./message.ts";

export const SchemaNodeKind = {
  File: 0,
  Struct: 1,
  Enum: 2,
  Interface: 3,
  Const: 4,
  Annotation: 5,
} as const;
export type SchemaNodeKind =
  (typeof SchemaNodeKind)[keyof typeof SchemaNodeKind];

export type SchemaNodeWhich =
  | "file"
  | "struct"
  | "enum"
  | "interface"
  | "const"
  | "annotation";

const NODE_WHICH_BY_TAG: readonly SchemaNodeWhich[] = [
  "file",
  "struct",
  "enum",
  "interface",
  "const",
  "annotation",
];

export const TypeKind = {
  Void: 0,
  Bool: 1,
  Int8: 2,
  Int16: 3,
  Int32: 4,
  Int64: 5,
  UInt8: 6,
  UInt16: 7,
  UInt32: 8,
  UInt64: 9,
  Float32: 10,
  Float64: 11,
  Text: 12,
  Data: 13,
  List: 14,
  Enum: 15,
  Struct: 16,
  Interface: 17,
  AnyPointer: 18,
} as const;
export type TypeKind = (typeof TypeKind)[keyof typeof TypeKind];

export type TypeWhich =
  | "void"
  | "bool"
  | "int8"
  | "int16"
  | "int32"
  | "int64"
  | "uint8"
  | "uint16"
  | "uint32"
  | "uint64"
  | "float32"
  | "float64"
  | "text"
  | "data"
  | "list"
  | "enum"
  | "struct"
  | "interface"
  | "anyPointer";

const TYPE_WHICH_BY_TAG: readonly TypeWhich[] = [
  "void",
  "bool",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "float32",
  "float64",
  "text",
  "data",
  "list",
  "enum",
  "struct",
  "interface",
  "anyPointer",
];

export type AnyPointerKind = "anyKind" | "struct" | "list" | "capability";

const ANY_POINTER_KINDS: readonly AnyPointerKind[] = [
  "anyKind",
  "struct",
  "list",
  "capability",
];

export const NO_DISCRIMINANT = 0xffff;

/** Decoded schema.capnp Value payload, retaining raw bits and pointer handles. */
export type SchemaValue =
  | { readonly which: "void" }
  | { readonly which: "bool"; readonly value: boolean }
  | {
      readonly which:
        | "int8"
        | "int16"
        | "int32"
        | "uint8"
        | "uint16"
        | "uint32"
        | "enum";
      readonly value: number;
    }
  | { readonly which: "int64" | "uint64"; readonly value: bigint }
  | {
      readonly which: "float32";
      readonly value: number;
      readonly rawBits: number;
    }
  | {
      readonly which: "float64";
      readonly value: number;
      readonly rawBits: bigint;
    }
  | { readonly which: "text"; readonly value: string; readonly ptr: Ptr }
  | { readonly which: "data"; readonly value: Uint8Array; readonly ptr: Ptr }
  | { readonly which: "list"; readonly ptr: Ptr }
  | { readonly which: "struct"; readonly ptr: Ptr }
  | { readonly which: "interface" }
  | { readonly which: "anyPointer"; readonly ptr: Ptr };

export interface NestedNodeInfo {
  readonly name: string;
  readonly id: bigint;
}

export interface RequestedFileImport {
  readonly id: bigint;
  readonly name: string;
}

export interface RequestedFileSchema {
  readonly id: bigint;
  readonly filename: string;
  readonly imports: readonly RequestedFileImport[];
}

export interface AnnotationTargets {
  readonly file: boolean;
  readonly const: boolean;
  readonly enum: boolean;
  readonly enumerant: boolean;
  readonly struct: boolean;
  readonly field: boolean;
  readonly union: boolean;
  readonly group: boolean;
  readonly interface: boolean;
  readonly method: boolean;
  readonly param: boolean;
  readonly annotation: boolean;
}

type BrandMap = ReadonlyMap<bigint, readonly Type[]>;
const EMPTY_BRAND: BrandMap = new Map();

/**
 * Part of a node that C++ `SchemaLoader::load` does not read. It is decoded
 * on first use, so a damaged part fails there and not at load.
 */
class Lazy<T> {
  private value: T | undefined;
  private decode: (() => T) | null;

  constructor(decode: () => T) {
    this.decode = decode;
  }

  get(): T {
    if (this.decode !== null) {
      this.value = this.decode();
      this.decode = null;
    }
    return this.value as T;
  }
}

interface RawAnnotationRecord {
  readonly id: bigint;
  readonly value: SchemaValue;
  readonly brandPtr: Ptr;
}

interface RawFieldRecord {
  readonly proto: Ptr;
  readonly name: string;
  readonly index: number;
  readonly codeOrder: number;
  readonly discriminantValue: number;
  readonly kind: "slot" | "group";
  /** A `which` past group, read as a slot; reload checks skip it as C++ does. */
  readonly unknownKind: boolean;
  readonly offset: number;
  readonly typePtr: Ptr | null;
  readonly groupTypeId: bigint;
  readonly defaultValue: SchemaValue;
  readonly hadExplicitDefault: boolean;
  readonly explicitOrdinal: number | null;
  readonly annotations: Lazy<readonly RawAnnotationRecord[]>;
}

interface RawEnumerantRecord {
  readonly proto: Ptr;
  readonly name: string;
  readonly ordinal: number;
  readonly codeOrder: number;
  readonly annotations: Lazy<readonly RawAnnotationRecord[]>;
}

interface RawSuperclassRecord {
  readonly id: bigint;
  readonly brandPtr: Ptr;
}

interface RawMethodRecord {
  readonly proto: Ptr;
  readonly name: string;
  readonly ordinal: number;
  readonly codeOrder: number;
  readonly implicitParameters: Lazy<readonly string[]>;
  readonly paramStructType: bigint;
  readonly paramBrandPtr: Ptr;
  readonly resultStructType: bigint;
  readonly resultBrandPtr: Ptr;
  readonly annotations: Lazy<readonly RawAnnotationRecord[]>;
}

interface RawNodeRecord {
  readonly proto: Ptr;
  readonly id: bigint;
  readonly displayName: string;
  readonly displayNamePrefixLength: number;
  readonly scopeId: bigint;
  readonly which: SchemaNodeWhich;
  readonly whichTag: number;
  readonly isGeneric: boolean;
  readonly parameterCount: number;
  readonly parameters: Lazy<readonly string[]>;
  readonly nestedNodes: Lazy<readonly NestedNodeInfo[]>;
  readonly annotations: Lazy<readonly RawAnnotationRecord[]>;
  readonly dataWordCount: number;
  readonly pointerCount: number;
  readonly preferredListEncoding: number;
  readonly isGroup: boolean;
  readonly discriminantCount: number;
  readonly discriminantOffset: number;
  readonly fields: readonly RawFieldRecord[];
  readonly enumerants: readonly RawEnumerantRecord[];
  readonly methods: readonly RawMethodRecord[];
  readonly superclasses: readonly RawSuperclassRecord[];
  readonly constTypePtr: Ptr | null;
  readonly constValue: SchemaValue;
  readonly annotationTypePtr: Ptr | null;
  readonly annotationTargets: AnnotationTargets;
}

const EMPTY_TARGETS: AnnotationTargets = {
  file: false,
  const: false,
  enum: false,
  enumerant: false,
  struct: false,
  field: false,
  union: false,
  group: false,
  interface: false,
  method: false,
  param: false,
  annotation: false,
};

function decodeSchemaValue(v: Ptr): SchemaValue {
  if (v.kind !== PtrKind.Struct) {
    return { which: "void" };
  }
  const tag = v.getU16(0);
  switch (tag) {
    case TypeKind.Void:
      return { which: "void" };
    case TypeKind.Bool:
      return { which: "bool", value: v.getBool(16) };
    case TypeKind.Int8:
      return { which: "int8", value: (v.getU8(2) << 24) >> 24 };
    case TypeKind.Int16:
      return { which: "int16", value: (v.getU16(2) << 16) >> 16 };
    case TypeKind.Int32:
      return { which: "int32", value: v.getU32(4) | 0 };
    case TypeKind.Int64:
      return { which: "int64", value: BigInt.asIntN(64, v.getU64(8)) };
    case TypeKind.UInt8:
      return { which: "uint8", value: v.getU8(2) };
    case TypeKind.UInt16:
      return { which: "uint16", value: v.getU16(2) };
    case TypeKind.UInt32:
      return { which: "uint32", value: v.getU32(4) >>> 0 };
    case TypeKind.UInt64:
      return { which: "uint64", value: v.getU64(8) };
    case TypeKind.Float32:
      return {
        which: "float32",
        value: v.getF32(4),
        rawBits: v.getU32(4) >>> 0,
      };
    case TypeKind.Float64:
      return {
        which: "float64",
        value: v.getF64(8),
        rawBits: v.getU64(8),
      };
    // C++ load checks only the tag of a Text or Data value, not its bytes.
    case TypeKind.Text: {
      let text: string | undefined;
      return {
        which: "text",
        get value() {
          text ??= v.getText(0);
          return text;
        },
        ptr: v.getP(0),
      };
    }
    case TypeKind.Data: {
      let data: Uint8Array | undefined;
      return {
        which: "data",
        get value() {
          data ??= v.getData(0);
          return data;
        },
        ptr: v.getP(0),
      };
    }
    case TypeKind.List:
      return { which: "list", ptr: v.getP(0) };
    case TypeKind.Enum:
      return { which: "enum", value: v.getU16(2) };
    case TypeKind.Struct:
      return { which: "struct", ptr: v.getP(0) };
    case TypeKind.Interface:
      return { which: "interface" };
    case TypeKind.AnyPointer:
      return { which: "anyPointer", ptr: v.getP(0) };
    default:
      return { which: "void" };
  }
}

function decodeAnnotations(list: Ptr): RawAnnotationRecord[] {
  if (list.kind !== PtrKind.List) return [];
  const out: RawAnnotationRecord[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    const a = list.listGetP(i);
    if (a.kind !== PtrKind.Struct) continue;
    out.push({
      id: a.getU64(0),
      value: decodeSchemaValue(a.getP(0)),
      brandPtr: a.getP(1),
    });
  }
  return out;
}

function lazyAnnotations(owner: Ptr, index: number): Lazy<readonly RawAnnotationRecord[]> {
  return new Lazy(() => decodeAnnotations(owner.getP(index)));
}

/**
 * C++ `readListPointer` for a struct list: a non-list pointer and a bit list
 * throw. Elements are read with `listGetStruct`, which views any other
 * element size as a struct.
 */
function readStructList(owner: Ptr, index: number): Ptr {
  const list = owner.getP(index, "list");
  if (list.kind === PtrKind.List) list.assertListCompat(0, 0);
  return list;
}

function decodeParameters(list: Ptr): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.listLen(); i++) out.push(list.listGetStruct(i).getText(0));
  return out;
}

function decodeNestedNodes(list: Ptr): NestedNodeInfo[] {
  const nestedNodes: NestedNodeInfo[] = [];
  if (list.kind !== PtrKind.List) return nestedNodes;
  for (let i = 0; i < list.listLen(); i++) {
    const nn = list.listGetP(i);
    if (nn.kind !== PtrKind.Struct) continue;
    nestedNodes.push({
      name: nn.getText(0),
      id: nn.getU64(0),
    });
  }
  return nestedNodes;
}

/**
 * Decode a node the way C++ `SchemaLoader::load` reads it: the parts its
 * Validator reads are read here with the C++ pointer kind checks, and the
 * parts it does not read (nested nodes, annotations, parameter names, the
 * bytes of a Text or Data value) are decoded on first use.
 */
function decodeRawNode(n: Ptr): RawNodeRecord {
  assertCapnp(n.kind === PtrKind.Struct, "KIND", "schema Node is not a struct");
  const id = n.getU64(0);
  const displayName = n.getText(0);
  const displayNamePrefixLength = n.getU32(8) >>> 0;
  const whichTag = n.getU16(12);
  const which: SchemaNodeWhich = NODE_WHICH_BY_TAG[whichTag] ?? "file";
  const scopeId = n.getU64(16);
  const isGeneric = n.getBool(288);

  const nestedNodes = new Lazy(() => decodeNestedNodes(n.getP(1)));
  const annotations = lazyAnnotations(n, 2);
  const parameterList = readStructList(n, 5);
  const parameterCount = parameterList.listLen();
  const parameters = new Lazy(() => decodeParameters(parameterList));

  let dataWordCount = 0;
  let pointerCount = 0;
  let preferredListEncoding = 0;
  let isGroup = false;
  let discriminantCount = 0;
  let discriminantOffset = 0;
  const fields: RawFieldRecord[] = [];
  const enumerants: RawEnumerantRecord[] = [];
  const methods: RawMethodRecord[] = [];
  const superclasses: RawSuperclassRecord[] = [];
  let constTypePtr: Ptr | null = null;
  let constValue: SchemaValue = { which: "void" };
  let annotationTypePtr: Ptr | null = null;
  let annotationTargets = EMPTY_TARGETS;

  if (which === "struct") {
    dataWordCount = n.getU16(14);
    pointerCount = n.getU16(24);
    preferredListEncoding = n.getU16(26);
    isGroup = n.getBool(224);
    discriminantCount = n.getU16(30);
    discriminantOffset = n.getU32(32) >>> 0;
    const flist = readStructList(n, 3);
    for (let i = 0; i < flist.listLen(); i++) {
      const f = flist.listGetStruct(i);
      const fWhich = f.getU16(8);
      const ordWhich = f.getU16(10);
      const explicitOrdinal = ordWhich === 1 ? f.getU16(12) : null;
      const discriminantValue = f.getU16(2, NO_DISCRIMINANT);
      if (fWhich === 1) {
        fields.push({
          proto: f,
          name: f.getText(0),
          index: i,
          codeOrder: f.getU16(0),
          discriminantValue,
          kind: "group",
          unknownKind: false,
          offset: 0,
          typePtr: null,
          groupTypeId: f.getU64(16),
          defaultValue: { which: "void" },
          hadExplicitDefault: false,
          explicitOrdinal,
          annotations: lazyAnnotations(f, 1),
        });
      } else {
        // C++ reads the slot of a slot field only; a field of an unknown kind is skipped.
        const expect = fWhich === 0 ? "struct" : undefined;
        fields.push({
          proto: f,
          name: f.getText(0),
          index: i,
          codeOrder: f.getU16(0),
          discriminantValue,
          kind: "slot",
          unknownKind: fWhich > 1,
          offset: f.getU32(4) >>> 0,
          typePtr: f.getP(2, expect),
          groupTypeId: 0n,
          defaultValue: decodeSchemaValue(f.getP(3, expect)),
          hadExplicitDefault: f.getBool(128),
          explicitOrdinal,
          annotations: lazyAnnotations(f, 1),
        });
      }
    }
  } else if (which === "enum") {
    const elist = readStructList(n, 3);
    for (let i = 0; i < elist.listLen(); i++) {
      const e = elist.listGetStruct(i);
      enumerants.push({
        proto: e,
        name: e.getText(0),
        ordinal: i,
        codeOrder: e.getU16(0),
        annotations: lazyAnnotations(e, 1),
      });
    }
  } else if (which === "interface") {
    const slist = readStructList(n, 4);
    for (let i = 0; i < slist.listLen(); i++) {
      const sc = slist.listGetStruct(i);
      superclasses.push({
        id: sc.getU64(0),
        brandPtr: sc.getP(0, "struct"),
      });
    }
    const mlist = readStructList(n, 3);
    for (let i = 0; i < mlist.listLen(); i++) {
      const m = mlist.listGetStruct(i);
      methods.push({
        proto: m,
        name: m.getText(0),
        ordinal: i,
        codeOrder: m.getU16(0),
        implicitParameters: new Lazy(() => decodeParameters(readStructList(m, 4))),
        paramStructType: m.getU64(8),
        paramBrandPtr: m.getP(2, "struct"),
        resultStructType: m.getU64(16),
        resultBrandPtr: m.getP(3, "struct"),
        annotations: lazyAnnotations(m, 1),
      });
    }
  } else if (which === "const") {
    constTypePtr = n.getP(3, "struct");
    constValue = decodeSchemaValue(n.getP(4, "struct"));
  } else if (which === "annotation") {
    annotationTypePtr = n.getP(3, "struct");
    annotationTargets = {
      file: n.getBool(112),
      const: n.getBool(113),
      enum: n.getBool(114),
      enumerant: n.getBool(115),
      struct: n.getBool(116),
      field: n.getBool(117),
      union: n.getBool(118),
      group: n.getBool(119),
      interface: n.getBool(120),
      method: n.getBool(121),
      param: n.getBool(122),
      annotation: n.getBool(123),
    };
  }

  return {
    proto: n,
    id,
    displayName,
    displayNamePrefixLength,
    scopeId,
    which,
    whichTag,
    isGeneric,
    parameterCount,
    parameters,
    nestedNodes,
    annotations,
    dataWordCount,
    pointerCount,
    preferredListEncoding,
    isGroup,
    discriminantCount,
    discriminantOffset,
    fields,
    enumerants,
    methods,
    superclasses,
    constTypePtr,
    constValue,
    annotationTypePtr,
    annotationTargets,
  };
}

function unionTag(p: Ptr | null): number {
  if (!p || p.kind !== PtrKind.Struct) return 0;
  return p.getU16(0);
}

/**
 * Data width of a schema Type tag. Null means the tag is outside the C++
 * switch, which leaves the field size at zero and skips the value-tag check.
 */
function slotLayout(typeTag: number): { bits: number; pointer: boolean } | null {
  switch (typeTag) {
    case TypeKind.Void:
      return { bits: 0, pointer: false };
    case TypeKind.Bool:
      return { bits: 1, pointer: false };
    case TypeKind.Int8:
    case TypeKind.UInt8:
      return { bits: 8, pointer: false };
    case TypeKind.Int16:
    case TypeKind.UInt16:
    case TypeKind.Enum:
      return { bits: 16, pointer: false };
    case TypeKind.Int32:
    case TypeKind.UInt32:
    case TypeKind.Float32:
      return { bits: 32, pointer: false };
    case TypeKind.Int64:
    case TypeKind.UInt64:
    case TypeKind.Float64:
      return { bits: 64, pointer: false };
    case TypeKind.Text:
    case TypeKind.Data:
    case TypeKind.List:
    case TypeKind.Struct:
    case TypeKind.Interface:
    case TypeKind.AnyPointer:
      return { bits: 0, pointer: true };
    default:
      return null;
  }
}

function assertValueMatches(
  typePtr: Ptr | null,
  valuePtr: Ptr,
): { bits: number; pointer: boolean } {
  const typeTag = unionTag(typePtr);
  const layout = slotLayout(typeTag);
  if (!layout) return { bits: 0, pointer: false };
  const valueTag = unionTag(valuePtr);
  if (valueTag !== typeTag) {
    schemaFail(
      `expected value.which() == expectedValueType [${valueTag} == ${typeTag}]; Value did not match type.; ` +
        `(uint)value.which() = ${valueTag}; (uint)expectedValueType = ${typeTag}`,
    );
  }
  return layout;
}

type LoadedNodes = ReadonlyMap<bigint, RawNodeRecord>;

type GroupSizer = (
  scopeId: bigint,
  dataWordCount: number,
  pointerCount: number,
) => void;

/**
 * The checks of C++ `totalSize` and `copyPointer` over every pointer below
 * `node`: bounds, far pointers, pointer kinds and the nesting limit. The
 * words are charged once, as the copy charges them.
 */
function assertNodeCopies(node: Ptr): void {
  const walk = { badCap: false };
  assertSlotCopies(node, walk);
  // totalSize accepts a capability. The copy that follows needs it in the cap table.
  if (walk.badCap) {
    throw new CapnpError("KIND", "Message contained invalid capability pointer.");
  }
}

/** Walk the pointer slots of struct `p`. C++ skips a null word before any check. */
function assertSlotCopies(p: Ptr, walk: { badCap: boolean }): void {
  const data = p.msg.segs[p.seg]!.data;
  const first = p.word + p.dwords;
  for (let k = 0; k < p.pwords; k++) {
    if (!isNullWord(data, first + k)) assertCopies(p.getP(k, "copy"), walk);
  }
}

function isNullWord(data: Uint8Array, word: number): boolean {
  const at = word * 8;
  return (
    (data[at]! | data[at + 1]! | data[at + 2]! | data[at + 3]! |
      data[at + 4]! | data[at + 5]! | data[at + 6]! | data[at + 7]!) === 0
  );
}

function assertCopies(p: Ptr, walk: { badCap: boolean }): void {
  if (p.kind === PtrKind.Struct) {
    assertSlotCopies(p, walk);
  } else if (p.kind === PtrKind.List) {
    if (p.esize === ElemSize.Pointer) {
      const data = p.msg.segs[p.seg]!.data;
      for (let i = 0; i < p.count; i++) {
        if (!isNullWord(data, p.word + i)) assertCopies(p.listGetP(i, "copy"), walk);
      }
    } else if (p.esize === ElemSize.Composite && p.pwords > 0) {
      for (let i = 0; i < p.count; i++) {
        // Element pointers sit at the list's own level, without the element check.
        const el = Ptr.struct(p.msg, p.seg, p.word + i * p.stepWords, p.dwords, p.pwords, p.depth);
        assertSlotCopies(el, walk);
      }
    }
  } else if (p.kind === PtrKind.Cap) {
    const slots = p.msg.capSlots;
    if (slots === null || p.count < 0 || p.count >= slots.length || slots[p.count] == null) {
      walk.badCap = true;
    }
  }
}

const uncheckedViews = new WeakMap<Message, Message>();

/** The node over its segments with no nesting or traversal limit, as C++ reads its copy. */
function uncheckedNode(node: Ptr): Ptr {
  if (node.bodyByte !== 0 || node.dataBits !== 0) return widenedNode(node);
  let view = uncheckedViews.get(node.msg);
  if (!view) {
    view = Message.fromSegments(
      node.msg.segs.map((s) => ({ data: s.data, words: s.words })),
      {
        depthLimit: 0x7fffffff,
        traversalWords: Number.POSITIVE_INFINITY,
        segmentLimit: node.msg.segs.length,
      },
    );
    uncheckedViews.set(node.msg, view);
  }
  return Ptr.struct(view, node.seg, node.word, node.dwords, node.pwords, -1);
}

/**
 * A sub-word node (an element of a data list) in a one-word data section
 * holding its bits, as C++ `copyStruct` widens it.
 */
function widenedNode(node: Ptr): Ptr {
  const data = new Uint8Array(WORD_BYTES);
  const at = node.word * WORD_BYTES + node.bodyByte;
  data.set(node.msg.segs[node.seg]!.data.subarray(at, at + node.dataBits / 8));
  const view = Message.fromSegments([{ data, words: 1 }], { segmentLimit: 1 });
  return Ptr.struct(view, 0, 0, 1, 0, -1);
}

/** Copy a decoded node onto the record Schema objects already reference. */
function overwriteRaw(target: RawNodeRecord, source: RawNodeRecord): void {
  Object.assign(target, source);
}

/** Raise a struct's stored size. C++ rewrites the node with the max of each count. */
function growStruct(
  raw: RawNodeRecord,
  dataWordCount: number,
  pointerCount: number,
): void {
  let dw = raw.dataWordCount;
  let pw = raw.pointerCount;
  if (dw < dataWordCount) dw = dataWordCount;
  if (pw < pointerCount) pw = pointerCount;
  if (dw === raw.dataWordCount && pw === raw.pointerCount) return;
  const slot = raw as { dataWordCount: number; pointerCount: number; proto: Ptr };
  slot.dataWordCount = dw;
  slot.pointerCount = pw;
  if (slot.proto.kind === PtrKind.Struct) {
    slot.proto = rewriteStructCounts(slot.proto, dw, pw);
  }
}

function rewriteStructCounts(
  proto: Ptr,
  dataWordCount: number,
  pointerCount: number,
): Ptr {
  // pointerCount sits at byte 24, so a body shorter than 4 words has to grow.
  const dwords = proto.dwords < 4 ? 4 : proto.dwords;
  const builder = new MessageBuilder();
  const node = builder.initRoot(dwords, proto.pwords);
  for (let i = 0; i < proto.dwords; i++) node.setU64(i * 8, proto.getU64(i * 8));
  for (let k = 0; k < proto.pwords; k++) {
    const child = proto.getP(k);
    if (child.kind !== PtrKind.Null) node.setP(k, child);
  }
  node.setU16(14, dataWordCount);
  node.setU16(24, pointerCount);
  return Message.fromFlat(builder.toFlat()).root();
}

/** Record a bound group's scope on the encoded node, as C++ applyGroupScope does. */
function rewriteGroupScope(proto: Ptr, scopeId: bigint): Ptr {
  const dwords = proto.dwords < 4 ? 4 : proto.dwords;
  const builder = new MessageBuilder();
  const node = builder.initRoot(dwords, proto.pwords);
  for (let i = 0; i < proto.dwords; i++) node.setU64(i * 8, proto.getU64(i * 8));
  for (let k = 0; k < proto.pwords; k++) {
    const child = proto.getP(k);
    if (child.kind !== PtrKind.Null) node.setP(k, child);
  }
  node.setU64(16, scopeId);
  node.setBool(224, true);
  return Message.fromFlat(builder.toFlat()).root();
}

/**
 * Pointer-ness of a Type tag, matching Validator's brand check. A tag the
 * C++ switch does not name stays a pointer, so the binding is allowed.
 */
function isPointerTypeTag(tag: number): boolean {
  switch (tag) {
    case TypeKind.Void:
    case TypeKind.Bool:
    case TypeKind.Int8:
    case TypeKind.Int16:
    case TypeKind.Int32:
    case TypeKind.Int64:
    case TypeKind.UInt8:
    case TypeKind.UInt16:
    case TypeKind.UInt32:
    case TypeKind.UInt64:
    case TypeKind.Float32:
    case TypeKind.Float64:
    case TypeKind.Enum:
      return false;
    default:
      return true;
  }
}

type UnknownKind = (id: bigint, expected: SchemaNodeWhich) => void;

/**
 * Throw the description of a failed C++ `KJ_REQUIRE` in the SchemaLoader:
 * `expected <condition>[ [<values>]]; <message>[; <name> = <value>]...`.
 */
function schemaFail(text: string): never {
  throw new CapnpError("SCHEMA", text);
}

/** A schema.capnp `Type`, printed as C++ `kj::str` prints a struct reader. */
function typeText(type: Ptr): string {
  // A null Type reads as the default, which is void.
  const tag = type.kind === PtrKind.Struct ? type.getU16(0) : 0;
  const name = TYPE_WHICH_BY_TAG[tag];
  if (name === undefined) return "()";
  if (tag < TypeKind.List) return `(${name} = void)`;
  if (tag === TypeKind.List) {
    const element = type.getP(0);
    return element.kind === PtrKind.Null
      ? "(list = ())"
      : `(list = (elementType = ${typeText(element)}))`;
  }
  if (tag !== TypeKind.AnyPointer) {
    const brand = type.getP(0);
    const brandPart = brand.kind === PtrKind.Null ? "" : `, brand = ${brandText(brand)}`;
    return `(${name} = (typeId = ${type.getU64(8)}${brandPart}))`;
  }
  switch (type.getU16(8)) {
    case 0: {
      const kind = ANY_POINTER_KINDS[type.getU16(10)];
      return kind === undefined
        ? "(anyPointer = (unconstrained = ()))"
        : `(anyPointer = (unconstrained = (${kind} = void)))`;
    }
    case 1:
      return `(anyPointer = (parameter = (scopeId = ${type.getU64(16)}, parameterIndex = ${type.getU16(10)})))`;
    case 2:
      return `(anyPointer = (implicitMethodParameter = (parameterIndex = ${type.getU16(10)})))`;
    default:
      return "(anyPointer = ())";
  }
}

function brandText(brand: Ptr): string {
  const scopes = brand.getP(0);
  if (scopes.kind === PtrKind.Null) return "()";
  const parts: string[] = [];
  for (let i = 0; i < scopes.listLen(); i++) {
    const scope = scopes.listGetStruct(i);
    const id = `scopeId = ${scope.getU64(0)}`;
    const which = scope.getU16(8);
    if (which === 1) {
      parts.push(`(${id}, inherit = void)`);
    } else if (which === 0) {
      const bind = scope.getP(0);
      if (bind.kind === PtrKind.Null) {
        parts.push(`(${id})`);
        continue;
      }
      const bindings: string[] = [];
      for (let j = 0; j < bind.listLen(); j++) {
        const binding = bind.listGetStruct(j);
        const bw = binding.getU16(0);
        if (bw === 0) bindings.push("(unbound = void)");
        else if (bw === 1) bindings.push(`(type = ${typeText(binding.getP(0))})`);
        else bindings.push("()");
      }
      parts.push(`(${id}, bind = [${bindings.join(", ")}])`);
    } else {
      parts.push(`(${id})`);
    }
  }
  return `(scopes = [${parts.join(", ")}])`;
}

function kindMismatch(id: bigint, expected: SchemaNodeWhich, node: RawNodeRecord): never {
  const want = NODE_WHICH_BY_TAG.indexOf(expected);
  schemaFail(
    `expected node.which() == expectedKind [${node.whichTag} == ${want}]; ` +
      `expected a different kind of node for this ID; id = ${id}; ` +
      `(uint)expectedKind = ${want}; (uint)node.which() = ${node.whichTag}; ` +
      `node.getDisplayName() = ${node.displayName}`,
  );
}

/**
 * Kind check from Validator::validateTypeId. A missing id is inserted as an
 * unresolved placeholder of the expected kind, as C++ loadEmpty does.
 */
function assertLoadedKind(
  loaded: LoadedNodes,
  id: bigint,
  expected: SchemaNodeWhich,
  onUnknown: UnknownKind,
): void {
  const existing = loaded.get(id);
  if (existing) {
    if (existing.which !== expected) kindMismatch(id, expected, existing);
    return;
  }
  onUnknown(id, expected);
  const created = loaded.get(id);
  assertCapnp(created !== undefined, "SCHEMA", "expected a different kind of node for this ID");
  if (created.which !== expected) kindMismatch(id, expected, created);
}

function assertBrand(
  brandPtr: Ptr | null,
  loaded: LoadedNodes,
  onUnknown: UnknownKind,
): void {
  if (!brandPtr || brandPtr.kind !== PtrKind.Struct) return;
  const scopes = readStructList(brandPtr, 0);
  for (let i = 0; i < scopes.listLen(); i++) {
    const scope = scopes.listGetStruct(i);
    // Brand.Scope: bind = 0, inherit = 1. Other tags are not errors.
    if (scope.getU16(8) !== 0) continue;
    const bindings = readStructList(scope, 0);
    for (let j = 0; j < bindings.listLen(); j++) {
      const binding = bindings.listGetStruct(j);
      // Brand.Binding: unbound = 0, type = 1.
      if (binding.getU16(0) !== 1) continue;
      const typePtr = binding.getP(0, "struct");
      assertSchemaType(typePtr, loaded, onUnknown);
      if (!isPointerTypeTag(unionTag(typePtr))) {
        schemaFail(
          `expected isPointer; generic type parameter must be a pointer type; type = ${typeText(typePtr)}`,
        );
      }
    }
  }
}

function assertSchemaType(
  typePtr: Ptr | null,
  loaded: LoadedNodes,
  onUnknown: UnknownKind,
): void {
  if (!typePtr || typePtr.kind !== PtrKind.Struct) return;
  const tag = typePtr.getU16(0);
  switch (tag) {
    case TypeKind.Struct:
      assertLoadedKind(loaded, typePtr.getU64(8), "struct", onUnknown);
      assertBrand(typePtr.getP(0, "struct"), loaded, onUnknown);
      break;
    case TypeKind.Enum:
      assertLoadedKind(loaded, typePtr.getU64(8), "enum", onUnknown);
      assertBrand(typePtr.getP(0, "struct"), loaded, onUnknown);
      break;
    case TypeKind.Interface:
      assertLoadedKind(loaded, typePtr.getU64(8), "interface", onUnknown);
      assertBrand(typePtr.getP(0, "struct"), loaded, onUnknown);
      break;
    case TypeKind.List:
      assertSchemaType(typePtr.getP(0, "struct"), loaded, onUnknown);
      break;
    default:
      break;
  }
}

const UNREACHABLE = "Supposedly-unreachable branch executed.";

/**
 * Type walk of C++ `makeDep`, which runs after validation when the node is
 * stored. A type tag or AnyPointer kind outside its switch is unreachable
 * there, although the Validator accepts it.
 */
function assertDepType(typePtr: Ptr): void {
  let type = typePtr;
  for (;;) {
    const tag = type.getU16(0);
    if (tag <= TypeKind.Data) return;
    switch (tag) {
      case TypeKind.List:
        type = type.getP(0, "struct");
        continue;
      case TypeKind.Enum:
      case TypeKind.Struct:
      case TypeKind.Interface:
        assertDepBrand(type.getP(0, "struct"));
        return;
      case TypeKind.AnyPointer:
        // AnyPointer: unconstrained = 0, parameter = 1, implicitMethodParameter = 2.
        assertCapnp(type.getU16(8) <= 2, "SCHEMA", UNREACHABLE);
        return;
      default:
        throw new CapnpError("SCHEMA", UNREACHABLE);
    }
  }
}

/** C++ `makeBranded` reads the type of every bound binding. */
function assertDepBrand(brandPtr: Ptr): void {
  const scopes = readStructList(brandPtr, 0);
  for (let i = 0; i < scopes.listLen(); i++) {
    const scope = scopes.listGetStruct(i);
    if (scope.getU16(8) !== 0) continue;
    const bindings = readStructList(scope, 0);
    for (let j = 0; j < bindings.listLen(); j++) {
      const binding = bindings.listGetStruct(j);
      if (binding.getU16(0) === 1) assertDepType(binding.getP(0, "struct"));
    }
  }
}

/** The types C++ `makeBrandedDependencies` passes to `makeDep` for a node. */
function assertNodeDeps(raw: RawNodeRecord): void {
  switch (raw.which) {
    case "const":
      if (raw.constTypePtr) assertDepType(raw.constTypePtr);
      break;
    case "struct":
      for (const field of raw.fields) {
        if (field.typePtr && field.proto.getU16(8) === 0) assertDepType(field.typePtr);
      }
      break;
    case "interface":
      for (const superclass of raw.superclasses) assertDepBrand(superclass.brandPtr);
      for (const method of raw.methods) {
        assertDepBrand(method.paramBrandPtr);
        assertDepBrand(method.resultBrandPtr);
      }
      break;
    default:
      break;
  }
}

function assertStructNode(
  raw: RawNodeRecord,
  loaded: LoadedNodes,
  onUnknown: UnknownKind,
  onGroup: GroupSizer,
  groupReferenceOk: (groupId: bigint, parentId: bigint) => boolean,
): void {
  const fields = raw.fields;
  const dataSizeInBits = (raw.dataWordCount * 64) >>> 0;
  const pointerCount = raw.pointerCount >>> 0;

  if (raw.discriminantCount > 0) {
    if (raw.discriminantCount === 1) {
      schemaFail(
        "expected structNode.getDiscriminantCount() != 1 [1 != 1]; union must have at least two members",
      );
    }
    if (raw.discriminantCount > fields.length) {
      schemaFail(
        `expected structNode.getDiscriminantCount() <= fields.size() [${raw.discriminantCount} <= ${fields.length}]; ` +
          "struct can't have more union fields than total fields",
      );
    }
    const discSpan = (raw.discriminantOffset + 1) * 16;
    if (discSpan > dataSizeInBits) {
      schemaFail(
        "expected (static_cast<uint64_t>(structNode.getDiscriminantOffset()) + 1) * 16 <= dataSizeInBits " +
          `[${discSpan} <= ${dataSizeInBits}]; union discriminant is out-of-bounds`,
      );
    }
  }

  const names = new Set<string>();
  const sawCodeOrder = new Array<boolean>(fields.length);
  const sawDiscriminant = new Array<boolean>(raw.discriminantCount);
  let discriminantPos = 0;
  let nonDiscriminantPos = raw.discriminantCount;
  let nextOrdinal = 0;

  for (const field of fields) {
    assertCapnp(
      !names.has(field.name),
      "SCHEMA",
      `duplicate name; name = ${field.name}`,
    );
    names.add(field.name);
    if (!(field.codeOrder < sawCodeOrder.length && !sawCodeOrder[field.codeOrder])) {
      schemaFail(
        "expected field.getCodeOrder() < sawCodeOrder.size() && !sawCodeOrder[field.getCodeOrder()]; invalid codeOrder",
      );
    }
    sawCodeOrder[field.codeOrder] = true;

    if (field.explicitOrdinal !== null) {
      if (field.explicitOrdinal < nextOrdinal) {
        schemaFail(
          `expected ordinal.getExplicit() >= nextOrdinal [${field.explicitOrdinal} >= ${nextOrdinal}]; ` +
            "fields were not ordered by ordinal",
        );
      }
      nextOrdinal = field.explicitOrdinal + 1;
    }

    if (field.discriminantValue !== NO_DISCRIMINANT) {
      if (
        !(
          field.discriminantValue < sawDiscriminant.length &&
          !sawDiscriminant[field.discriminantValue]
        )
      ) {
        schemaFail(
          "expected field.getDiscriminantValue() < sawDiscriminantValue.size() && " +
            "!sawDiscriminantValue[field.getDiscriminantValue()]; invalid discriminantValue",
        );
      }
      sawDiscriminant[field.discriminantValue] = true;
      discriminantPos += 1;
    } else {
      if (nonDiscriminantPos >= fields.length) {
        schemaFail(
          `expected nonDiscriminantPos < fields.size() [${nonDiscriminantPos} < ${fields.length}]; ` +
            "discriminantCount did not match fields",
        );
      }
      nonDiscriminantPos += 1;
    }

    // Field union: slot = 0, group = 1. Any other tag has no check.
    const fieldWhich = field.proto.getU16(8);
    if (fieldWhich === 0) {
      assertSchemaType(field.typePtr, loaded, onUnknown);
      const layout = assertValueMatches(field.typePtr, field.proto.getP(3, "struct"));
      const offsetEnd = field.offset + 1;
      if (
        !(
          layout.bits * offsetEnd <= dataSizeInBits &&
          (layout.pointer ? offsetEnd : 0) <= pointerCount
        )
      ) {
        schemaFail(
          "expected fieldBits * (offset + 1) <= dataSizeInBits && fieldIsPointer * (offset + 1) <= pointerCount; " +
            `field offset out-of-bounds; offset = ${field.offset}; dataSizeInBits = ${dataSizeInBits}; ` +
            `pointerCount = ${pointerCount}`,
        );
      }
    } else if (fieldWhich === 1) {
      if (!groupReferenceOk(field.groupTypeId, raw.id)) {
        schemaFail(
          "expected loader.isGroupReferenceValid(groupId, nodeId); " +
            `group field's type is not a group scoped to this struct; groupId = ${field.groupTypeId}`,
        );
      }
      assertLoadedKind(loaded, field.groupTypeId, "struct", onUnknown);
    }
  }

  assertCapnp(
    discriminantPos === raw.discriminantCount,
    "SCHEMA",
    "discriminantCount did not match fields",
  );
  assertCapnp(
    nonDiscriminantPos === fields.length,
    "SCHEMA",
    "discriminantCount did not match fields",
  );

  if (raw.isGroup) {
    if (raw.scopeId === 0n) {
      schemaFail("expected scopeId != 0 [0 != 0]; group node missing scopeId");
    }
    // C++ requireStructSize grows the scope before the parent kind check.
    onGroup(raw.scopeId, raw.dataWordCount, raw.pointerCount);
    assertLoadedKind(loaded, raw.scopeId, "struct", onUnknown);
  }
}

function assertEnumNode(raw: RawNodeRecord): void {
  const enumerants = raw.enumerants;
  const names = new Set<string>();
  const sawCodeOrder = new Array<boolean>(enumerants.length);
  for (const enumerant of enumerants) {
    assertCapnp(
      !names.has(enumerant.name),
      "SCHEMA",
      `duplicate name; name = ${enumerant.name}`,
    );
    names.add(enumerant.name);
    if (!(enumerant.codeOrder < sawCodeOrder.length && !sawCodeOrder[enumerant.codeOrder])) {
      schemaFail(
        "expected enumerant.getCodeOrder() < enumerants.size() && " +
          `!sawCodeOrder[enumerant.getCodeOrder()]; invalid codeOrder; enumerant.getName() = ${enumerant.name}`,
      );
    }
    sawCodeOrder[enumerant.codeOrder] = true;
  }
}

function assertInterfaceNode(
  raw: RawNodeRecord,
  loaded: LoadedNodes,
  onUnknown: UnknownKind,
): void {
  for (const superclass of raw.superclasses) {
    assertLoadedKind(loaded, superclass.id, "interface", onUnknown);
    assertBrand(superclass.brandPtr, loaded, onUnknown);
  }

  const names = new Set<string>();
  const sawCodeOrder = new Array<boolean>(raw.methods.length);
  for (const method of raw.methods) {
    assertCapnp(
      !names.has(method.name),
      "SCHEMA",
      `duplicate name; name = ${method.name}`,
    );
    names.add(method.name);
    if (!(method.codeOrder < sawCodeOrder.length && !sawCodeOrder[method.codeOrder])) {
      schemaFail(
        "expected method.getCodeOrder() < methods.size() && !sawCodeOrder[method.getCodeOrder()]; invalid codeOrder",
      );
    }
    sawCodeOrder[method.codeOrder] = true;
    assertLoadedKind(loaded, method.paramStructType, "struct", onUnknown);
    assertBrand(method.paramBrandPtr, loaded, onUnknown);
    assertLoadedKind(loaded, method.resultStructType, "struct", onUnknown);
    assertBrand(method.resultBrandPtr, loaded, onUnknown);
  }
}

/**
 * SchemaLoader checks. A failure throws before the node is stored.
 * Field and discriminant spans use the widened 1.6.1 product.
 */
function validateLoadedNode(
  raw: RawNodeRecord,
  loaded: LoadedNodes,
  onGroup: GroupSizer,
  onUnknown: UnknownKind,
  groupScopeOk: boolean,
  groupReferenceOk: (groupId: bigint, parentId: bigint) => boolean,
): void {
  if (raw.parameterCount > 0 && !raw.isGeneric) {
    schemaFail(
      "expected node.getIsGeneric(); if parameter list is non-empty, isGeneric must be true",
    );
  }

  if (!groupScopeOk) {
    schemaFail(
      "expected loader.isGroupScopeConsistent(node); " +
        "group node does not belong to the struct that references it",
    );
  }

  switch (raw.which) {
    case "struct":
      assertStructNode(raw, loaded, onUnknown, onGroup, groupReferenceOk);
      break;
    case "enum":
      assertEnumNode(raw);
      break;
    case "interface":
      assertInterfaceNode(raw, loaded, onUnknown);
      break;
    case "const":
      assertSchemaType(raw.constTypePtr, loaded, onUnknown);
      assertValueMatches(raw.constTypePtr, raw.proto.getP(4, "struct"));
      break;
    case "annotation":
      assertSchemaType(raw.annotationTypePtr, loaded, onUnknown);
      break;
    default:
      break;
  }
}

export interface BrandParameterRef {
  readonly scopeId: bigint;
  readonly index: number;
}

export interface ImplicitParameterRef {
  readonly index: number;
}

/** Applied annotation instance on a schema declaration or member. */
export class AppliedAnnotation {
  readonly id: bigint;
  readonly rawValue: SchemaValue;
  private readonly loader: SchemaLoader;
  private readonly brandPtr: Ptr;
  private readonly parentBrand: BrandMap;

  /** @internal */
  constructor(
    loader: SchemaLoader,
    raw: RawAnnotationRecord,
    parentBrand: BrandMap,
  ) {
    this.id = raw.id;
    this.rawValue = raw.value;
    this.loader = loader;
    this.brandPtr = raw.brandPtr;
    this.parentBrand = parentBrand;
  }

  getSchema(): AnnotationSchema | null {
    const s = this.loader.tryGet(this.id, this.brandPtr, this.parentBrand);
    return s && s.which === "annotation" ? s.asAnnotation() : null;
  }

  getType(): Type | null {
    const s = this.getSchema();
    return s ? s.getType() : null;
  }
}

function resolveAnnotationId(idOrSchema: bigint | AnnotationSchema): bigint {
  return typeof idOrSchema === "bigint" ? idOrSchema : idOrSchema.id;
}

/** Cap'n Proto reflection Type (models capnp::Type). */
export class Type {
  readonly which: TypeWhich;
  readonly whichCode: number;
  private readonly _schema: Schema | ListSchema | null;
  private readonly _anyKind: AnyPointerKind;
  private readonly _brandParam: BrandParameterRef | null;
  private readonly _implicitParam: ImplicitParameterRef | null;
  private _listOfThis: ListSchema | null = null;

  private constructor(
    which: TypeWhich,
    whichCode: number,
    schema: Schema | ListSchema | null = null,
    anyKind: AnyPointerKind = "anyKind",
    brandParam: BrandParameterRef | null = null,
    implicitParam: ImplicitParameterRef | null = null,
  ) {
    this.which = which;
    this.whichCode = whichCode;
    this._schema = schema;
    this._anyKind = anyKind;
    this._brandParam = brandParam;
    this._implicitParam = implicitParam;
  }

  static readonly VOID = new Type("void", TypeKind.Void);
  static readonly BOOL = new Type("bool", TypeKind.Bool);
  static readonly INT8 = new Type("int8", TypeKind.Int8);
  static readonly INT16 = new Type("int16", TypeKind.Int16);
  static readonly INT32 = new Type("int32", TypeKind.Int32);
  static readonly INT64 = new Type("int64", TypeKind.Int64);
  static readonly UINT8 = new Type("uint8", TypeKind.UInt8);
  static readonly UINT16 = new Type("uint16", TypeKind.UInt16);
  static readonly UINT32 = new Type("uint32", TypeKind.UInt32);
  static readonly UINT64 = new Type("uint64", TypeKind.UInt64);
  static readonly FLOAT32 = new Type("float32", TypeKind.Float32);
  static readonly FLOAT64 = new Type("float64", TypeKind.Float64);
  static readonly TEXT = new Type("text", TypeKind.Text);
  static readonly DATA = new Type("data", TypeKind.Data);
  static readonly ANY_POINTER = new Type(
    "anyPointer",
    TypeKind.AnyPointer,
    null,
    "anyKind",
  );
  static readonly ANY_STRUCT = new Type(
    "anyPointer",
    TypeKind.AnyPointer,
    null,
    "struct",
  );
  static readonly ANY_LIST = new Type(
    "anyPointer",
    TypeKind.AnyPointer,
    null,
    "list",
  );
  static readonly CAPABILITY = new Type(
    "anyPointer",
    TypeKind.AnyPointer,
    null,
    "capability",
  );

  static primitive(which: TypeWhich): Type {
    switch (which) {
      case "void":
        return Type.VOID;
      case "bool":
        return Type.BOOL;
      case "int8":
        return Type.INT8;
      case "int16":
        return Type.INT16;
      case "int32":
        return Type.INT32;
      case "int64":
        return Type.INT64;
      case "uint8":
        return Type.UINT8;
      case "uint16":
        return Type.UINT16;
      case "uint32":
        return Type.UINT32;
      case "uint64":
        return Type.UINT64;
      case "float32":
        return Type.FLOAT32;
      case "float64":
        return Type.FLOAT64;
      case "text":
        return Type.TEXT;
      case "data":
        return Type.DATA;
      case "anyPointer":
        return Type.ANY_POINTER;
      default:
        throw new CapnpError("ARG", `not a primitive type: ${which}`);
    }
  }

  static fromStruct(schema: StructSchema): Type {
    return schema._getOrCreateType(() => new Type("struct", TypeKind.Struct, schema));
  }

  static fromEnum(schema: EnumSchema): Type {
    return schema._getOrCreateType(() => new Type("enum", TypeKind.Enum, schema));
  }

  static fromInterface(schema: InterfaceSchema): Type {
    return schema._getOrCreateType(
      () => new Type("interface", TypeKind.Interface, schema),
    );
  }

  static fromList(schema: ListSchema): Type {
    return schema._getOrCreateType(() => new Type("list", TypeKind.List, schema));
  }

  /** @internal */
  _getOrCreateList(factory: () => ListSchema): ListSchema {
    if (!this._listOfThis) {
      this._listOfThis = factory();
    }
    return this._listOfThis;
  }

  static anyPointer(kind: AnyPointerKind = "anyKind"): Type {
    switch (kind) {
      case "anyKind":
        return Type.ANY_POINTER;
      case "struct":
        return Type.ANY_STRUCT;
      case "list":
        return Type.ANY_LIST;
      case "capability":
        return Type.CAPABILITY;
    }
  }

  static fromBrandParameter(scopeId: bigint, index: number): Type {
    return new Type("anyPointer", TypeKind.AnyPointer, null, "anyKind", {
      scopeId,
      index,
    });
  }

  static fromImplicitParameter(index: number): Type {
    return new Type(
      "anyPointer",
      TypeKind.AnyPointer,
      null,
      "anyKind",
      null,
      { index },
    );
  }

  isVoid(): boolean {
    return this.whichCode === TypeKind.Void;
  }
  isBool(): boolean {
    return this.whichCode === TypeKind.Bool;
  }
  isInt8(): boolean {
    return this.whichCode === TypeKind.Int8;
  }
  isInt16(): boolean {
    return this.whichCode === TypeKind.Int16;
  }
  isInt32(): boolean {
    return this.whichCode === TypeKind.Int32;
  }
  isInt64(): boolean {
    return this.whichCode === TypeKind.Int64;
  }
  isUInt8(): boolean {
    return this.whichCode === TypeKind.UInt8;
  }
  isUInt16(): boolean {
    return this.whichCode === TypeKind.UInt16;
  }
  isUInt32(): boolean {
    return this.whichCode === TypeKind.UInt32;
  }
  isUInt64(): boolean {
    return this.whichCode === TypeKind.UInt64;
  }
  isFloat32(): boolean {
    return this.whichCode === TypeKind.Float32;
  }
  isFloat64(): boolean {
    return this.whichCode === TypeKind.Float64;
  }
  isText(): boolean {
    return this.whichCode === TypeKind.Text;
  }
  isData(): boolean {
    return this.whichCode === TypeKind.Data;
  }
  isList(): boolean {
    return this.whichCode === TypeKind.List;
  }
  isEnum(): boolean {
    return this.whichCode === TypeKind.Enum;
  }
  isStruct(): boolean {
    return this.whichCode === TypeKind.Struct;
  }
  isInterface(): boolean {
    return this.whichCode === TypeKind.Interface;
  }
  isAnyPointer(): boolean {
    return this.whichCode === TypeKind.AnyPointer;
  }

  isPointerType(): boolean {
    return (
      this.whichCode === TypeKind.Text ||
      this.whichCode === TypeKind.Data ||
      this.whichCode === TypeKind.List ||
      this.whichCode === TypeKind.Struct ||
      this.whichCode === TypeKind.Interface ||
      this.whichCode === TypeKind.AnyPointer
    );
  }

  whichAnyPointerKind(): AnyPointerKind {
    assertCapnp(this.isAnyPointer(), "KIND", "Type is not AnyPointer");
    return this._anyKind;
  }

  getBrandParameter(): BrandParameterRef | null {
    assertCapnp(this.isAnyPointer(), "KIND", "Type is not AnyPointer");
    return this._brandParam;
  }

  getImplicitParameter(): ImplicitParameterRef | null {
    assertCapnp(this.isAnyPointer(), "KIND", "Type is not AnyPointer");
    return this._implicitParam;
  }

  asStruct(): StructSchema {
    assertCapnp(
      this.whichCode === TypeKind.Struct && this._schema instanceof StructSchema,
      "KIND",
      `expected struct type, got ${this.which}`,
    );
    return this._schema;
  }

  asEnum(): EnumSchema {
    assertCapnp(
      this.whichCode === TypeKind.Enum && this._schema instanceof EnumSchema,
      "KIND",
      `expected enum type, got ${this.which}`,
    );
    return this._schema;
  }

  asInterface(): InterfaceSchema {
    assertCapnp(
      this.whichCode === TypeKind.Interface &&
        this._schema instanceof InterfaceSchema,
      "KIND",
      `expected interface type, got ${this.which}`,
    );
    return this._schema;
  }

  asList(): ListSchema {
    assertCapnp(
      this.whichCode === TypeKind.List && this._schema instanceof ListSchema,
      "KIND",
      `expected list type, got ${this.which}`,
    );
    return this._schema;
  }

  wrapInList(depth = 1): Type {
    let cur: Type = this;
    for (let i = 0; i < depth; i++) {
      cur = Type.fromList(ListSchema.of(cur));
    }
    return cur;
  }

  /** Canonical string key used for brand memoization and type equality. */
  canonicalKey(): string {
    switch (this.whichCode) {
      case TypeKind.List:
        return `L(${this.asList().getElementType().canonicalKey()})`;
      case TypeKind.Struct:
        return `S:${this.asStruct().brandKey}`;
      case TypeKind.Enum:
        return `E:${this.asEnum().brandKey}`;
      case TypeKind.Interface:
        return `I:${this.asInterface().brandKey}`;
      case TypeKind.AnyPointer:
        if (this._brandParam) {
          return `P:${this._brandParam.scopeId.toString(16)}#${this._brandParam.index}`;
        }
        if (this._implicitParam) {
          return `M:#${this._implicitParam.index}`;
        }
        return `A:${this._anyKind}`;
      default:
        return this.which;
    }
  }

  equals(other: Type): boolean {
    if (this === other) return true;
    return this.canonicalKey() === other.canonicalKey();
  }
}

/** Schema for a `List(T)` type (models capnp::ListSchema). */
export class ListSchema {
  readonly elementType: Type;
  private _selfType: Type | null = null;

  private constructor(elementType: Type) {
    this.elementType = elementType;
  }

  static of(elementType: Type): ListSchema {
    return elementType._getOrCreateList(() => new ListSchema(elementType));
  }

  /** @internal */
  _getOrCreateType(factory: () => Type): Type {
    if (!this._selfType) {
      this._selfType = factory();
    }
    return this._selfType;
  }

  getElementType(): Type {
    return this.elementType;
  }

  whichElementType(): TypeWhich {
    return this.elementType.which;
  }

  whichElementTypeCode(): number {
    return this.elementType.whichCode;
  }

  getStructElementType(): StructSchema {
    return this.elementType.asStruct();
  }

  getEnumElementType(): EnumSchema {
    return this.elementType.asEnum();
  }

  getListElementType(): ListSchema {
    return this.elementType.asList();
  }

  getInterfaceElementType(): InterfaceSchema {
    return this.elementType.asInterface();
  }

  /** Wire ElemSize code used when allocating a list of this element type. */
  wireElementSize(): number {
    switch (this.elementType.whichCode) {
      case TypeKind.Void:
        return ElemSize.Void;
      case TypeKind.Bool:
        return ElemSize.Bit;
      case TypeKind.Int8:
      case TypeKind.UInt8:
        return ElemSize.Byte;
      case TypeKind.Int16:
      case TypeKind.UInt16:
      case TypeKind.Enum:
        return ElemSize.TwoBytes;
      case TypeKind.Int32:
      case TypeKind.UInt32:
      case TypeKind.Float32:
        return ElemSize.FourBytes;
      case TypeKind.Int64:
      case TypeKind.UInt64:
      case TypeKind.Float64:
        return ElemSize.EightBytes;
      case TypeKind.Text:
      case TypeKind.Data:
      case TypeKind.List:
      case TypeKind.Interface:
      case TypeKind.AnyPointer:
        return ElemSize.Pointer;
      case TypeKind.Struct:
        return ElemSize.Composite;
      default:
        throw new CapnpError("KIND", `unsupported list element ${this.elementType.which}`);
    }
  }

  asType(): Type {
    return Type.fromList(this);
  }
}

/** Base wrapper around a compiled schema.capnp Node (models capnp::Schema). */
export class Schema {
  readonly loader: SchemaLoader;
  /** @internal */
  readonly raw: RawNodeRecord;
  /** @internal */
  readonly brandMap: BrandMap;
  /** @internal */
  readonly brandKey: string;
  private _annotations: readonly AppliedAnnotation[] | null = null;
  private _annotationSrc: Lazy<readonly RawAnnotationRecord[]> | null = null;
  private _selfType: Type | null = null;

  /** @internal */
  _getOrCreateType(factory: () => Type): Type {
    if (!this._selfType) {
      this._selfType = factory();
    }
    return this._selfType;
  }

  /** @internal */
  constructor(
    loader: SchemaLoader,
    raw: RawNodeRecord,
    brandMap: BrandMap,
    brandKey: string,
  ) {
    this.loader = loader;
    this.raw = raw;
    this.brandMap = brandMap;
    this.brandKey = brandKey;
  }

  get id(): bigint {
    return this.raw.id;
  }

  get which(): SchemaNodeWhich {
    return this.raw.which;
  }

  get displayName(): string {
    return this.raw.displayName;
  }

  get displayNamePrefixLength(): number {
    return this.raw.displayNamePrefixLength;
  }

  get scopeId(): bigint {
    return this.raw.scopeId;
  }

  get isGeneric(): boolean {
    return this.raw.isGeneric;
  }

  get parameters(): readonly string[] {
    return this.raw.parameters.get();
  }

  get nestedNodes(): readonly NestedNodeInfo[] {
    return this.raw.nestedNodes.get();
  }

  getProto(): Ptr {
    return this.raw.proto;
  }

  getShortDisplayName(): string {
    return this.raw.displayName.slice(this.raw.displayNamePrefixLength);
  }

  getUnqualifiedName(): string {
    return this.getShortDisplayName();
  }

  isBranded(): boolean {
    return this.brandMap.size > 0;
  }

  getGeneric(): Schema {
    if (!this.isBranded()) return this;
    return this.loader.get(this.id);
  }

  getBrandArgumentsAtScope(scopeId: bigint): readonly Type[] {
    return this.brandMap.get(scopeId) ?? [];
  }

  getAnnotations(): readonly AppliedAnnotation[] {
    if (!this._annotations || this._annotationSrc !== this.raw.annotations) {
      this._annotationSrc = this.raw.annotations;
      this._annotations = this.raw.annotations.get().map(
        (a) => new AppliedAnnotation(this.loader, a, this.brandMap),
      );
    }
    return this._annotations;
  }

  hasAnnotation(idOrSchema: bigint | AnnotationSchema): boolean {
    return this.findAnnotation(idOrSchema) !== null;
  }

  findAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation | null {
    const id = resolveAnnotationId(idOrSchema);
    for (const a of this.getAnnotations()) {
      if (a.id === id) return a;
    }
    return null;
  }

  getAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation {
    const found = this.findAnnotation(idOrSchema);
    assertCapnp(
      found !== null,
      "ARG",
      `annotation 0x${resolveAnnotationId(idOrSchema).toString(16)} not present on ${this.displayName}`,
    );
    return found;
  }

  asStruct(): StructSchema {
    assertCapnp(
      this instanceof StructSchema,
      "KIND",
      `Schema ${this.displayName} is ${this.which}, not struct`,
    );
    return this;
  }

  asEnum(): EnumSchema {
    assertCapnp(
      this instanceof EnumSchema,
      "KIND",
      `Schema ${this.displayName} is ${this.which}, not enum`,
    );
    return this;
  }

  asInterface(): InterfaceSchema {
    assertCapnp(
      this instanceof InterfaceSchema,
      "KIND",
      `Schema ${this.displayName} is ${this.which}, not interface`,
    );
    return this;
  }

  asConst(): ConstSchema {
    assertCapnp(
      this instanceof ConstSchema,
      "KIND",
      `Schema ${this.displayName} is ${this.which}, not const`,
    );
    return this;
  }

  asAnnotation(): AnnotationSchema {
    assertCapnp(
      this instanceof AnnotationSchema,
      "KIND",
      `Schema ${this.displayName} is ${this.which}, not annotation`,
    );
    return this;
  }
}

/** One field of a StructSchema (models capnp::StructSchema::Field). */
export class StructField {
  private readonly parent: StructSchema;
  /** @internal */
  readonly raw: RawFieldRecord;
  private _type: Type | null = null;
  private _annotations: readonly AppliedAnnotation[] | null = null;

  /** @internal */
  constructor(parent: StructSchema, raw: RawFieldRecord) {
    this.parent = parent;
    this.raw = raw;
  }

  get name(): string {
    return this.raw.name;
  }

  get index(): number {
    return this.raw.index;
  }

  get codeOrder(): number {
    return this.raw.codeOrder;
  }

  get discriminantValue(): number {
    return this.raw.discriminantValue;
  }

  get isUnionMember(): boolean {
    return this.raw.discriminantValue !== NO_DISCRIMINANT;
  }

  get kind(): "slot" | "group" {
    return this.raw.kind;
  }

  get offset(): number {
    return this.raw.offset;
  }

  get defaultValue(): SchemaValue {
    return this.raw.defaultValue;
  }

  get hadExplicitDefault(): boolean {
    return this.raw.hadExplicitDefault;
  }

  get explicitOrdinal(): number | null {
    return this.raw.explicitOrdinal;
  }

  getProto(): Ptr {
    return this.raw.proto;
  }

  getIndex(): number {
    return this.raw.index;
  }

  getContainingStruct(): StructSchema {
    return this.parent;
  }

  isSlot(): boolean {
    return this.raw.kind === "slot";
  }

  isGroup(): boolean {
    return this.raw.kind === "group";
  }

  getType(): Type {
    if (!this._type) {
      if (this.raw.kind === "group") {
        // Group nodes share the enclosing struct's generic brand bindings.
        const groupSchema = this.parent.loader
          .dependency(this.raw.groupTypeId, null, this.parent.brandMap, true)
          .asStruct();
        this._type = Type.fromStruct(groupSchema);
      } else {
        this._type = this.parent.loader.interpretType(
          this.raw.typePtr,
          this.parent.brandMap,
        );
      }
    }
    return this._type;
  }

  getAnnotations(): readonly AppliedAnnotation[] {
    if (!this._annotations) {
      this._annotations = this.raw.annotations.get().map(
        (a) => new AppliedAnnotation(this.parent.loader, a, this.parent.brandMap),
      );
    }
    return this._annotations;
  }

  hasAnnotation(idOrSchema: bigint | AnnotationSchema): boolean {
    return this.findAnnotation(idOrSchema) !== null;
  }

  findAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation | null {
    const id = resolveAnnotationId(idOrSchema);
    for (const a of this.getAnnotations()) {
      if (a.id === id) return a;
    }
    return null;
  }

  getAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation {
    const found = this.findAnnotation(idOrSchema);
    assertCapnp(
      found !== null,
      "ARG",
      `annotation 0x${resolveAnnotationId(idOrSchema).toString(16)} not present on field ${this.name}`,
    );
    return found;
  }
}

/** Struct or group schema (models capnp::StructSchema). */
export class StructSchema extends Schema {
  static readonly Field = StructField;

  private _fields: readonly StructField[] | null = null;
  private _fieldSrc: readonly RawFieldRecord[] | null = null;
  private _unionFields: readonly StructField[] | null = null;
  private _nonUnionFields: readonly StructField[] | null = null;
  private _byName: Map<string, StructField> | null = null;
  private _byDisc: Map<number, StructField> | null = null;

  private syncFields(): readonly StructField[] {
    if (this._fields && this._fieldSrc === this.raw.fields) return this._fields;
    this._fieldSrc = this.raw.fields;
    this._fields = this.raw.fields.map((f) => new StructField(this, f));
    this._unionFields = null;
    this._nonUnionFields = null;
    this._byName = null;
    this._byDisc = null;
    return this._fields;
  }

  get dataWordCount(): number {
    return this.raw.dataWordCount;
  }

  get pointerCount(): number {
    return this.raw.pointerCount;
  }

  get preferredListEncoding(): number {
    return this.raw.preferredListEncoding;
  }

  get isGroup(): boolean {
    return this.raw.isGroup;
  }

  get discriminantCount(): number {
    return this.raw.discriminantCount;
  }

  /** Offset of the 16-bit union tag in multiples of 16 bits (byteOffset = discriminantOffset * 2). */
  get discriminantOffset(): number {
    return this.raw.discriminantOffset;
  }

  getFields(): readonly StructField[] {
    return this.syncFields();
  }

  getFieldsByCodeOrder(): readonly StructField[] {
    return [...this.getFields()].sort((a, b) => a.codeOrder - b.codeOrder);
  }

  getUnionFields(): readonly StructField[] {
    this.syncFields();
    if (!this._unionFields) {
      this._unionFields = this.syncFields().filter((f) => f.isUnionMember);
    }
    return this._unionFields;
  }

  getNonUnionFields(): readonly StructField[] {
    this.syncFields();
    if (!this._nonUnionFields) {
      this._nonUnionFields = this.syncFields().filter((f) => !f.isUnionMember);
    }
    return this._nonUnionFields;
  }

  findFieldByName(name: string): StructField | null {
    this.syncFields();
    if (!this._byName) {
      this._byName = new Map();
      for (const f of this.syncFields()) {
        this._byName.set(f.name, f);
      }
    }
    return this._byName.get(name) ?? null;
  }

  getFieldByName(name: string): StructField {
    const f = this.findFieldByName(name);
    assertCapnp(
      f !== null,
      "ARG",
      `struct ${this.getShortDisplayName()} has no field '${name}'`,
    );
    return f;
  }

  getFieldByDiscriminant(discriminant: number): StructField | null {
    if (this.discriminantCount === 0) return null;
    this.syncFields();
    if (!this._byDisc) {
      this._byDisc = new Map();
      for (const f of this.getUnionFields()) {
        this._byDisc.set(f.discriminantValue, f);
      }
    }
    return this._byDisc.get(discriminant) ?? null;
  }

  mayContainCapabilities(seen: Set<string> = new Set()): boolean {
    if (seen.has(this.brandKey)) return false;
    seen.add(this.brandKey);
    for (const f of this.getFields()) {
      let t = f.getType();
      while (t.isList()) t = t.asList().getElementType();
      if (t.isInterface()) return true;
      if (t.isAnyPointer()) {
        const k = t.whichAnyPointerKind();
        if (k === "anyKind" || k === "capability" || k === "struct" || k === "list") {
          return true;
        }
      }
      if (t.isStruct() && t.asStruct().mayContainCapabilities(seen)) {
        return true;
      }
    }
    return false;
  }

  asType(): Type {
    return Type.fromStruct(this);
  }
}

/** One member of an EnumSchema (models capnp::EnumSchema::Enumerant). */
export class Enumerant {
  private readonly parent: EnumSchema;
  /** @internal */
  readonly raw: RawEnumerantRecord;
  private _annotations: readonly AppliedAnnotation[] | null = null;

  /** @internal */
  constructor(parent: EnumSchema, raw: RawEnumerantRecord) {
    this.parent = parent;
    this.raw = raw;
  }

  get name(): string {
    return this.raw.name;
  }

  get ordinal(): number {
    return this.raw.ordinal;
  }

  get codeOrder(): number {
    return this.raw.codeOrder;
  }

  getProto(): Ptr {
    return this.raw.proto;
  }

  getOrdinal(): number {
    return this.raw.ordinal;
  }

  getIndex(): number {
    return this.raw.ordinal;
  }

  getContainingEnum(): EnumSchema {
    return this.parent;
  }

  getAnnotations(): readonly AppliedAnnotation[] {
    if (!this._annotations) {
      this._annotations = this.raw.annotations.get().map(
        (a) => new AppliedAnnotation(this.parent.loader, a, this.parent.brandMap),
      );
    }
    return this._annotations;
  }

  hasAnnotation(idOrSchema: bigint | AnnotationSchema): boolean {
    return this.findAnnotation(idOrSchema) !== null;
  }

  findAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation | null {
    const id = resolveAnnotationId(idOrSchema);
    for (const a of this.getAnnotations()) {
      if (a.id === id) return a;
    }
    return null;
  }

  getAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation {
    const found = this.findAnnotation(idOrSchema);
    assertCapnp(
      found !== null,
      "ARG",
      `annotation 0x${resolveAnnotationId(idOrSchema).toString(16)} not present on enumerant ${this.name}`,
    );
    return found;
  }
}

/** Enum schema (models capnp::EnumSchema). */
export class EnumSchema extends Schema {
  static readonly Enumerant = Enumerant;

  private _enumerants: readonly Enumerant[] | null = null;
  private _enumerantSrc: readonly RawEnumerantRecord[] | null = null;
  private _byName: Map<string, Enumerant> | null = null;

  getEnumerants(): readonly Enumerant[] {
    if (!this._enumerants || this._enumerantSrc !== this.raw.enumerants) {
      this._enumerantSrc = this.raw.enumerants;
      this._enumerants = this.raw.enumerants.map((e) => new Enumerant(this, e));
      this._byName = null;
    }
    return this._enumerants;
  }

  findEnumerantByName(name: string): Enumerant | null {
    this.getEnumerants();
    if (!this._byName) {
      this._byName = new Map();
      for (const e of this.getEnumerants()) {
        this._byName.set(e.name, e);
      }
    }
    return this._byName.get(name) ?? null;
  }

  getEnumerantByName(name: string): Enumerant {
    const e = this.findEnumerantByName(name);
    assertCapnp(
      e !== null,
      "ARG",
      `enum ${this.getShortDisplayName()} has no enumerant '${name}'`,
    );
    return e;
  }

  asType(): Type {
    return Type.fromEnum(this);
  }
}

/** One RPC method of an InterfaceSchema (models capnp::InterfaceSchema::Method). */
export class InterfaceMethod {
  private readonly parent: InterfaceSchema;
  /** @internal */
  readonly raw: RawMethodRecord;
  private _paramType: StructSchema | null = null;
  private _resultType: StructSchema | null = null;
  private _annotations: readonly AppliedAnnotation[] | null = null;

  /** @internal */
  constructor(parent: InterfaceSchema, raw: RawMethodRecord) {
    this.parent = parent;
    this.raw = raw;
  }

  get name(): string {
    return this.raw.name;
  }

  get ordinal(): number {
    return this.raw.ordinal;
  }

  get codeOrder(): number {
    return this.raw.codeOrder;
  }

  get implicitParameters(): readonly string[] {
    return this.raw.implicitParameters.get();
  }

  getProto(): Ptr {
    return this.raw.proto;
  }

  getOrdinal(): number {
    return this.raw.ordinal;
  }

  getIndex(): number {
    return this.raw.ordinal;
  }

  getContainingInterface(): InterfaceSchema {
    return this.parent;
  }

  getParamType(): StructSchema {
    if (!this._paramType) {
      this._paramType = this.parent.loader
        .dependency(this.raw.paramStructType, this.raw.paramBrandPtr, this.parent.brandMap)
        .asStruct();
    }
    return this._paramType;
  }

  getResultType(): StructSchema {
    if (!this._resultType) {
      this._resultType = this.parent.loader
        .dependency(this.raw.resultStructType, this.raw.resultBrandPtr, this.parent.brandMap)
        .asStruct();
    }
    return this._resultType;
  }

  getAnnotations(): readonly AppliedAnnotation[] {
    if (!this._annotations) {
      this._annotations = this.raw.annotations.get().map(
        (a) => new AppliedAnnotation(this.parent.loader, a, this.parent.brandMap),
      );
    }
    return this._annotations;
  }

  hasAnnotation(idOrSchema: bigint | AnnotationSchema): boolean {
    return this.findAnnotation(idOrSchema) !== null;
  }

  findAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation | null {
    const id = resolveAnnotationId(idOrSchema);
    for (const a of this.getAnnotations()) {
      if (a.id === id) return a;
    }
    return null;
  }

  getAnnotation(idOrSchema: bigint | AnnotationSchema): AppliedAnnotation {
    const found = this.findAnnotation(idOrSchema);
    assertCapnp(
      found !== null,
      "ARG",
      `annotation 0x${resolveAnnotationId(idOrSchema).toString(16)} not present on method ${this.name}`,
    );
    return found;
  }
}

/** Interface schema (models capnp::InterfaceSchema). */
export class InterfaceSchema extends Schema {
  static readonly Method = InterfaceMethod;

  private _methods: readonly InterfaceMethod[] | null = null;
  private _methodSrc: readonly RawMethodRecord[] | null = null;
  private _superclasses: readonly InterfaceSchema[] | null = null;
  private _superSrc: readonly RawSuperclassRecord[] | null = null;

  getMethods(): readonly InterfaceMethod[] {
    if (!this._methods || this._methodSrc !== this.raw.methods) {
      this._methodSrc = this.raw.methods;
      this._methods = this.raw.methods.map((m) => new InterfaceMethod(this, m));
    }
    return this._methods;
  }

  getSuperclasses(): readonly InterfaceSchema[] {
    if (!this._superclasses || this._superSrc !== this.raw.superclasses) {
      this._superSrc = this.raw.superclasses;
      this._superclasses = this.raw.superclasses.map((sc) =>
        this.loader.dependency(sc.id, sc.brandPtr, this.brandMap).asInterface(),
      );
    }
    return this._superclasses;
  }

  findMethodByName(name: string): InterfaceMethod | null {
    return this.findMethodByNameBounded(name, { steps: 0 });
  }

  private findMethodByNameBounded(
    name: string,
    budget: { steps: number },
  ): InterfaceMethod | null {
    assertCapnp(++budget.steps <= 256, "DEPTH", "interface hierarchy too deep");
    for (const m of this.getMethods()) {
      if (m.name === name) return m;
    }
    for (const sc of this.getSuperclasses()) {
      const hit = sc.findMethodByNameBounded(name, budget);
      if (hit) return hit;
    }
    return null;
  }

  getMethodByName(name: string): InterfaceMethod {
    const m = this.findMethodByName(name);
    assertCapnp(
      m !== null,
      "ARG",
      `interface ${this.getShortDisplayName()} has no method '${name}'`,
    );
    return m;
  }

  extends(other: InterfaceSchema): boolean {
    return this.extendsBounded(other, { steps: 0 });
  }

  private extendsBounded(
    other: InterfaceSchema,
    budget: { steps: number },
  ): boolean {
    assertCapnp(++budget.steps <= 256, "DEPTH", "interface hierarchy too deep");
    if (this === other) return true;
    for (const sc of this.getSuperclasses()) {
      if (sc.extendsBounded(other, budget)) return true;
    }
    return false;
  }

  findSuperclass(typeId: bigint): InterfaceSchema | null {
    return this.findSuperclassBounded(typeId, { steps: 0 });
  }

  private findSuperclassBounded(
    typeId: bigint,
    budget: { steps: number },
  ): InterfaceSchema | null {
    assertCapnp(++budget.steps <= 256, "DEPTH", "interface hierarchy too deep");
    if (this.id === typeId) return this;
    for (const sc of this.getSuperclasses()) {
      const hit = sc.findSuperclassBounded(typeId, budget);
      if (hit) return hit;
    }
    return null;
  }

  asType(): Type {
    return Type.fromInterface(this);
  }
}

/** Constant schema declaration (models capnp::ConstSchema). */
export class ConstSchema extends Schema {
  private _type: Type | null = null;
  private _typeSrc: Ptr | null = null;

  get rawValue(): SchemaValue {
    return this.raw.constValue;
  }

  getType(): Type {
    if (!this._type || this._typeSrc !== this.raw.constTypePtr) {
      this._typeSrc = this.raw.constTypePtr;
      this._type = this.loader.interpretType(this.raw.constTypePtr, this.brandMap);
    }
    return this._type;
  }
}

/** Annotation declaration schema (models schema.capnp Node.annotation). */
export class AnnotationSchema extends Schema {
  private _type: Type | null = null;
  private _typeSrc: Ptr | null = null;

  get targets(): AnnotationTargets {
    return this.raw.annotationTargets;
  }

  getType(): Type {
    if (!this._type || this._typeSrc !== this.raw.annotationTypePtr) {
      this._typeSrc = this.raw.annotationTypePtr;
      this._type = this.loader.interpretType(this.raw.annotationTypePtr, this.brandMap);
    }
    return this._type;
  }
}

function formatBrandKey(id: bigint, brandMap: BrandMap): string {
  const base = id.toString(16);
  if (brandMap.size === 0) return base;
  const entries = [...brandMap.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const parts = entries.map(
    ([scopeId, args]) =>
      `${scopeId.toString(16)}=[${args.map((t) => t.canonicalKey()).join(",")}]`,
  );
  return `${base}<${parts.join(";")}>`;
}

type SchemaDirection = "equivalent" | "older" | "newer";

const MIXED_DIRECTION =
  "Schema node contains some changes that are upgrades and some that are downgrades.  All changes must be in the same direction for compatibility.";

function upgradeStructSize(tag: number): {
  dataWordCount: number;
  pointerCount: number;
} {
  const layout = slotLayout(tag);
  if (!layout || layout.bits === 0) {
    return { dataWordCount: 0, pointerCount: layout?.pointer ? 1 : 0 };
  }
  return { dataWordCount: 1, pointerCount: 0 };
}

function canUpgradeToData(typePtr: Ptr | null): boolean {
  const tag = unionTag(typePtr);
  if (tag === TypeKind.Text) return true;
  if (tag !== TypeKind.List || !typePtr || typePtr.kind !== PtrKind.Struct) return false;
  const element = unionTag(typePtr.getP(0));
  return element === TypeKind.Int8 || element === TypeKind.UInt8;
}

function valueKindTag(which: SchemaValue["which"]): number {
  return TYPE_WHICH_BY_TAG.indexOf(which);
}

function assertDefaultCompatible(existing: SchemaValue, replacement: SchemaValue): void {
  const tag = valueKindTag(existing.which);
  if (existing.which !== replacement.which) {
    schemaFail(
      `expected value.which() == replacement.which() [${tag} == ${valueKindTag(replacement.which)}]`,
    );
  }
  const layout = slotLayout(tag);
  if (!layout || layout.pointer || layout.bits === 0) return;
  if (
    !("value" in existing && "value" in replacement && existing.value === replacement.value)
  ) {
    const getter = VALUE_GETTERS[tag]!;
    const a = defaultText(existing, tag);
    const b = defaultText(replacement, tag);
    schemaFail(
      `expected value.${getter}() == replacement.${getter}() [${a} == ${b}]; default value changed`,
    );
  }
}

/** Getter names of schema.capnp `Value` members with a data-section value, by tag. */
const VALUE_GETTERS: readonly (string | undefined)[] = [
  undefined,
  "getBool",
  "getInt8",
  "getInt16",
  "getInt32",
  "getInt64",
  "getUint8",
  "getUint16",
  "getUint32",
  "getUint64",
  "getFloat32",
  "getFloat64",
  undefined,
  undefined,
  undefined,
  "getEnum",
];

/** A default value as `kj::str` prints it. */
function defaultText(value: SchemaValue, tag: number): string {
  if (!("value" in value)) return "";
  const v = value.value;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" && (tag === TypeKind.Float32 || tag === TypeKind.Float64)) {
    return kjFloatText(v, tag === TypeKind.Float32);
  }
  return String(v);
}

/**
 * KJ prints a float with `%.*g` at 6 significant digits (15 for a double), and
 * at 8 (17) when that does not read back as the same value. It drops every `+`.
 */
function kjFloatText(v: number, single: boolean): string {
  if (Number.isNaN(v)) return "nan";
  if (v === Number.POSITIVE_INFINITY) return "inf";
  if (v === Number.NEGATIVE_INFINITY) return "-inf";
  let text = formatG(v, single ? 6 : 15);
  const back = Number(text);
  if ((single ? Math.fround(back) : back) !== v) text = formatG(v, single ? 8 : 17);
  return text.replaceAll("+", "");
}

/** C `%.<precision>g`. */
function formatG(v: number, precision: number): string {
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const exp = Number(v.toExponential(precision - 1).split("e")[1]);
  if (exp < -4 || exp >= precision) {
    const [mantissa, e] = v.toExponential(precision - 1).split("e");
    const m = stripZeros(mantissa!);
    const n = Number(e);
    return `${m}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
  }
  return stripZeros(v.toFixed(Math.max(0, precision - 1 - exp)));
}

function stripZeros(text: string): string {
  if (!text.includes(".")) return text;
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

function assertTypeIdSame(
  typePtr: Ptr | null,
  replacementPtr: Ptr | null,
  getter: string,
  message: string,
): void {
  const id = typePtr && typePtr.kind === PtrKind.Struct ? typePtr.getU64(8) : 0n;
  const replacementId =
    replacementPtr && replacementPtr.kind === PtrKind.Struct ? replacementPtr.getU64(8) : 0n;
  if (id !== replacementId) {
    schemaFail(
      `expected replacement.${getter}().getTypeId() == type.${getter}().getTypeId() ` +
        `[${replacementId} == ${id}]; ${message}`,
    );
  }
}

function compareId(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * C++ SchemaLoader::CompatibilityChecker. A newer reload replaces the node.
 * An equivalent or older reload keeps the first. A conflict throws.
 */
class SchemaCompat {
  private direction: SchemaDirection = "equivalent";
  private readonly existing: RawNodeRecord;
  private readonly replacement: RawNodeRecord;
  private readonly loadPlaceholder: (nodePtr: Ptr) => void;

  constructor(
    existing: RawNodeRecord,
    replacement: RawNodeRecord,
    loadPlaceholder: (nodePtr: Ptr) => void,
  ) {
    this.existing = existing;
    this.replacement = replacement;
    this.loadPlaceholder = loadPlaceholder;
  }

  run(): SchemaDirection {
    if (this.existing.whichTag !== this.replacement.whichTag) {
      schemaFail(
        `expected node.which() == replacement.which() [${this.existing.whichTag} == ${this.replacement.whichTag}]; ` +
          "kind of declaration changed",
      );
    }
    this.noteCount(this.existing.parameterCount, this.replacement.parameterCount);
    switch (this.existing.which) {
      case "struct":
        this.checkStruct();
        break;
      case "enum":
        this.checkEnum();
        break;
      case "interface":
        this.checkInterface();
        break;
      default:
        break;
    }
    return this.direction;
  }

  private noteNewer(): void {
    if (this.direction === "equivalent") this.direction = "newer";
    else if (this.direction === "older") {
      assertCapnp(false, "SCHEMA", MIXED_DIRECTION);
    }
  }

  private noteOlder(): void {
    if (this.direction === "equivalent") this.direction = "older";
    else if (this.direction === "newer") {
      assertCapnp(false, "SCHEMA", MIXED_DIRECTION);
    }
  }

  private noteCount(before: number, after: number): void {
    if (after > before) this.noteNewer();
    else if (after < before) this.noteOlder();
  }

  private checkStruct(): void {
    const existing = this.existing;
    const replacement = this.replacement;
    this.noteCount(existing.dataWordCount, replacement.dataWordCount);
    this.noteCount(existing.pointerCount, replacement.pointerCount);
    this.noteCount(existing.discriminantCount, replacement.discriminantCount);
    if (existing.discriminantCount > 0 && replacement.discriminantCount > 0) {
      if (existing.discriminantOffset !== replacement.discriminantOffset) {
        schemaFail(
          "expected replacement.getDiscriminantOffset() == structNode.getDiscriminantOffset() " +
            `[${replacement.discriminantOffset} == ${existing.discriminantOffset}]; union discriminant position changed`,
        );
      }
    }
    this.noteCount(existing.fields.length, replacement.fields.length);
    const count = Math.min(existing.fields.length, replacement.fields.length);
    for (let i = 0; i < count; i++) {
      this.checkField(existing.fields[i]!, replacement.fields[i]!);
    }
    if (existing.isGroup) {
      if (replacement.isGroup) {
        if (replacement.scopeId !== existing.scopeId) {
          schemaFail(
            `expected replacementScopeId == scopeId [${replacement.scopeId} == ${existing.scopeId}]; ` +
              "group node's scope changed",
          );
        }
      } else {
        this.noteOlder();
      }
    } else if (replacement.isGroup) {
      this.noteNewer();
    }
  }

  private checkField(field: RawFieldRecord, replacement: RawFieldRecord): void {
    const disc = field.discriminantValue === NO_DISCRIMINANT ? 0 : field.discriminantValue;
    const replacementDisc =
      replacement.discriminantValue === NO_DISCRIMINANT ? 0 : replacement.discriminantValue;
    if (disc !== replacementDisc) {
      schemaFail(
        `expected discriminant == replacementDiscriminant [${disc} == ${replacementDisc}]; Field discriminant changed.`,
      );
    }
    if (field.unknownKind || replacement.unknownKind) return;
    if (field.kind === "slot") {
      if (replacement.kind === "slot") {
        this.checkType(field.typePtr, replacement.typePtr, false);
        assertDefaultCompatible(field.defaultValue, replacement.defaultValue);
        if (field.offset !== replacement.offset) {
          schemaFail(
            `expected slot.getOffset() == replacementSlot.getOffset() [${field.offset} == ${replacement.offset}]; ` +
              "field position changed",
          );
        }
        return;
      }
      this.loadUpgrade(field.typePtr, replacement.groupTypeId, this.existing, field);
      return;
    }
    if (replacement.kind === "slot") {
      this.loadUpgrade(replacement.typePtr, field.groupTypeId, this.replacement, replacement);
      return;
    }
    if (field.groupTypeId !== replacement.groupTypeId) {
      schemaFail(
        "expected field.getGroup().getTypeId() == replacement.getGroup().getTypeId() " +
          `[${field.groupTypeId} == ${replacement.groupTypeId}]; group id changed`,
      );
    }
  }

  private checkEnum(): void {
    this.noteCount(this.existing.enumerants.length, this.replacement.enumerants.length);
  }

  private checkInterface(): void {
    const left = this.existing.superclasses.map((sc) => sc.id).sort(compareId);
    const right = this.replacement.superclasses.map((sc) => sc.id).sort(compareId);
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      if (i === left.length) {
        this.noteNewer();
        break;
      }
      if (j === right.length) {
        this.noteOlder();
        break;
      }
      const a = left[i]!;
      const b = right[j]!;
      if (a < b) {
        this.noteOlder();
        i += 1;
      } else if (a > b) {
        this.noteNewer();
        j += 1;
      } else {
        i += 1;
        j += 1;
      }
    }
    this.noteCount(this.existing.methods.length, this.replacement.methods.length);
    const count = Math.min(this.existing.methods.length, this.replacement.methods.length);
    for (let n = 0; n < count; n++) {
      const method = this.existing.methods[n]!;
      const replacement = this.replacement.methods[n]!;
      if (method.paramStructType !== replacement.paramStructType) {
        schemaFail(
          "expected method.getParamStructType() == replacement.getParamStructType() " +
            `[${method.paramStructType} == ${replacement.paramStructType}]; Updated method has different parameters.`,
        );
      }
      if (method.resultStructType !== replacement.resultStructType) {
        schemaFail(
          "expected method.getResultStructType() == replacement.getResultStructType() " +
            `[${method.resultStructType} == ${replacement.resultStructType}]; Updated method has different results.`,
        );
      }
    }
  }

  private checkType(
    typePtr: Ptr | null,
    replacementPtr: Ptr | null,
    allowStruct: boolean,
  ): void {
    const tag = unionTag(typePtr);
    const replacementTag = unionTag(replacementPtr);
    if (tag !== replacementTag) {
      if (replacementTag === TypeKind.Data && canUpgradeToData(typePtr)) {
        this.noteNewer();
        return;
      }
      if (tag === TypeKind.Data && canUpgradeToData(replacementPtr)) {
        this.noteOlder();
        return;
      }
      if (replacementTag === TypeKind.AnyPointer && isPointerTypeTag(tag)) {
        this.noteNewer();
        return;
      }
      if (tag === TypeKind.AnyPointer && isPointerTypeTag(replacementTag)) {
        this.noteOlder();
        return;
      }
      if (allowStruct) {
        if (tag === TypeKind.Struct && typePtr && typePtr.kind === PtrKind.Struct) {
          this.loadUpgrade(replacementPtr, typePtr.getU64(8), null, null);
          return;
        }
        if (
          replacementTag === TypeKind.Struct &&
          replacementPtr &&
          replacementPtr.kind === PtrKind.Struct
        ) {
          this.loadUpgrade(typePtr, replacementPtr.getU64(8), null, null);
          return;
        }
      }
      assertCapnp(false, "SCHEMA", "a type was changed");
    }
    switch (tag) {
      case TypeKind.List: {
        const element = typePtr && typePtr.kind === PtrKind.Struct ? typePtr.getP(0) : null;
        const replacementElement =
          replacementPtr && replacementPtr.kind === PtrKind.Struct
            ? replacementPtr.getP(0)
            : null;
        this.checkType(element, replacementElement, true);
        return;
      }
      case TypeKind.Enum:
        assertTypeIdSame(typePtr, replacementPtr, "getEnum", "type changed enum type");
        return;
      case TypeKind.Struct:
        assertTypeIdSame(
          typePtr,
          replacementPtr,
          "getStruct",
          "type changed to incompatible struct type",
        );
        return;
      case TypeKind.Interface:
        assertTypeIdSame(
          typePtr,
          replacementPtr,
          "getInterface",
          "type changed to incompatible interface type",
        );
        return;
      default:
        return;
    }
  }

  private loadUpgrade(
    typePtr: Ptr | null,
    structTypeId: bigint,
    matchNode: RawNodeRecord | null,
    matchField: RawFieldRecord | null,
  ): void {
    const tag = unionTag(typePtr);
    let size = upgradeStructSize(tag);
    if (matchNode) {
      assertCapnp(matchNode.which === "struct", "SCHEMA", "a type was changed");
      size = {
        dataWordCount: matchNode.dataWordCount,
        pointerCount: matchNode.pointerCount,
      };
    }
    this.loadPlaceholder(
      placeholderNode(
        structTypeId,
        `(unknown type used in ${this.existing.displayName})`,
        "struct",
        (node) => {
          node.setU16(14, size.dataWordCount);
          node.setU16(24, size.pointerCount);
          const field = node.initList(3, 1, 3, 4);
          field.setText(0, "member0");
          field.setU16(0, 0);
          field.setU16(8, 0);
          if (typePtr && typePtr.kind === PtrKind.Struct) field.setP(2, typePtr);
          if (matchField) {
            assertCapnp(matchField.kind === "slot", "SCHEMA", "a type was changed");
            if (matchField.explicitOrdinal !== null) {
              field.setU16(10, 1);
              field.setU16(12, matchField.explicitOrdinal);
            }
            field.setU32(4, matchField.offset >>> 0);
            const valuePtr = matchField.proto.getP(3);
            if (valuePtr.kind !== PtrKind.Null) field.setP(3, valuePtr);
            else initZeroValue(field, tag);
          } else {
            field.setU16(10, 1);
            field.setU16(12, 0);
            field.setU32(4, 0);
            initZeroValue(field, tag);
          }
        },
      ),
    );
  }
}

function placeholderNode(
  id: bigint,
  name: string,
  which: SchemaNodeWhich,
  fill?: (node: StructBuilder) => void,
): Ptr {
  const builder = new MessageBuilder();
  const node = builder.initRoot(6, 6);
  node.setU64(0, id);
  node.setText(0, name);
  node.setU16(12, NODE_WHICH_BY_TAG.indexOf(which));
  fill?.(node);
  return Message.fromFlat(builder.toFlat()).root();
}

const STREAM_RESULT_ID = 0x995f9a3377c0b16en;

/** The node C++ 1.6.1 compiles into `capnp::StreamResult`, from `capnp/stream.capnp`. */
function streamResultNode(): Ptr {
  const builder = new MessageBuilder();
  const node = builder.initRoot(6, 6);
  node.setU64(0, STREAM_RESULT_ID);
  node.setText(0, "capnp/stream.capnp:StreamResult");
  node.setU32(8, 19);
  node.setU16(12, NODE_WHICH_BY_TAG.indexOf("struct"));
  node.setU64(16, 0x86c366a91393f3f8n);
  node.setU16(26, ElemSize.Composite);
  node.initList(1, 0, 1, 1);
  return Message.fromFlat(builder.toFlat()).root();
}

function initZeroValue(field: StructBuilder, tag: number): void {
  field.initStruct(3, 2, 1).setU16(0, tag);
}

interface GroupRef {
  groupId: bigint;
  parentId: bigint;
}

interface LoaderSnap {
  placeholders: Set<bigint>;
  initialized: Set<bigint>;
  sizes: Map<bigint, { dataWordCount: number; pointerCount: number }>;
  groupScopes: Map<bigint, bigint>;
  instanceKeys: Set<string>;
}

/**
 * Runtime registry of Cap'n Proto schema nodes (models capnp::SchemaLoader).
 */
export class SchemaLoader {
  private readonly rawNodes = new Map<bigint, RawNodeRecord>();
  private readonly instances = new Map<string, Schema>();
  private readonly reqFiles: RequestedFileSchema[] = [];
  /** Largest group size that must fit in each struct, keyed by type id. */
  private readonly structSizeRequirements = new Map<
    bigint,
    { dataWordCount: number; pointerCount: number }
  >();
  /** Group id to the struct that references it as a group field. */
  private readonly groupScopes = new Map<bigint, bigint>();
  /** Nodes created by a field upgrade before the real declaration is loaded. */
  private readonly placeholders = new Set<bigint>();
  /**
   * Placeholders a dependency read has published. After that read, an
   * equivalent reload keeps the placeholder body.
   */
  private readonly initialized = new Set<bigint>();
  /** Outermost ingest snapshots the loader and rolls a rejection back. */
  private txDepth = 0;
  /**
   * During an ingest, the first saved state of each record the ingest
   * changes, or null for a record the ingest adds.
   */
  private journal: Map<bigint, RawNodeRecord | null> | null = null;

  static fromCgr(input: Uint8Array | Message): SchemaLoader {
    const loader = new SchemaLoader();
    loader.loadCgr(input);
    return loader;
  }

  loadNode(nodePtr: Ptr): Schema {
    return this.get(this.ingestReaderNode(nodePtr));
  }

  /**
   * C++ `SchemaLoader::load` copies the node before it validates the copy.
   * The copy checks every pointer, and the copy is read without limits.
   */
  private ingestReaderNode(nodePtr: Ptr): bigint {
    if (nodePtr.kind !== PtrKind.Struct) return this.ingest(nodePtr, false);
    assertNodeCopies(nodePtr);
    return this.ingest(uncheckedNode(nodePtr), false);
  }

  private ingest(nodePtr: Ptr, isPlaceholder: boolean): bigint {
    const snap = this.txDepth === 0 ? this.captureLoader() : null;
    this.txDepth += 1;
    try {
      const raw = decodeRawNode(nodePtr);
      const groupRefs = this.prepareNode(raw, isPlaceholder);
      this.adoptNode(raw, isPlaceholder, groupRefs);
      return raw.id;
    } catch (err) {
      if (snap) this.restoreLoader(snap);
      throw err;
    } finally {
      this.txDepth -= 1;
      if (snap) this.journal = null;
    }
  }

  /** Save record `id` before its first change in this ingest. */
  private saveRecord(id: bigint): void {
    const journal = this.journal;
    if (journal === null || journal.has(id)) return;
    const raw = this.rawNodes.get(id);
    journal.set(id, raw ? { ...raw } : null);
  }

  private captureLoader(): LoaderSnap {
    this.journal = new Map();
    const sizes = new Map<bigint, { dataWordCount: number; pointerCount: number }>();
    for (const [id, size] of this.structSizeRequirements) {
      sizes.set(id, { dataWordCount: size.dataWordCount, pointerCount: size.pointerCount });
    }
    return {
      placeholders: new Set(this.placeholders),
      initialized: new Set(this.initialized),
      sizes,
      groupScopes: new Map(this.groupScopes),
      instanceKeys: new Set(this.instances.keys()),
    };
  }

  private restoreLoader(snap: LoaderSnap): void {
    for (const [id, saved] of this.journal!) {
      const live = this.rawNodes.get(id);
      if (saved === null) this.rawNodes.delete(id);
      else if (live) Object.assign(live, saved);
      else this.rawNodes.set(id, saved);
    }
    this.placeholders.clear();
    for (const id of snap.placeholders) this.placeholders.add(id);
    this.initialized.clear();
    for (const id of snap.initialized) this.initialized.add(id);
    this.structSizeRequirements.clear();
    for (const [id, size] of snap.sizes) {
      this.structSizeRequirements.set(id, {
        dataWordCount: size.dataWordCount,
        pointerCount: size.pointerCount,
      });
    }
    this.groupScopes.clear();
    for (const [groupId, parentId] of snap.groupScopes) {
      this.groupScopes.set(groupId, parentId);
    }
    for (const key of this.instances.keys()) {
      if (!snap.instanceKeys.has(key)) this.instances.delete(key);
    }
  }

  /**
   * Keep a new node, or a strictly newer reload. An equivalent or older
   * reload keeps the first node, except an unread placeholder, which
   * accepts an equivalent reload. An incompatible reload throws.
   * The stored record is updated in place. A placeholder mark is written
   * only for a newly inserted id, and cleared when a real node arrives.
   *
   * A compatibility check can insert upgrade placeholders and grow structs
   * before it throws, and prepareNode can grow a parent before that throw.
   * The outermost ingest rolls those mutations back: node records,
   * placeholder marks, size requirements, group scopes, and instances added
   * for the load.
   */
  private adoptNode(
    raw: RawNodeRecord,
    isPlaceholder: boolean,
    groupRefs: readonly GroupRef[],
  ): void {
    const existing = this.rawNodes.get(raw.id);
    if (!existing) {
      assertNodeDeps(raw);
      this.saveRecord(raw.id);
      this.rawNodes.set(raw.id, raw);
      if (isPlaceholder) this.placeholders.add(raw.id);
      this.commitGroupRefs(groupRefs);
      return;
    }
    const direction = new SchemaCompat(existing, raw, (ptr) => {
      this.ingest(ptr, true);
    }).run();
    const wasPlaceholder = this.placeholders.has(existing.id);
    // Prefer the reload while no dependency read has published this placeholder.
    const preferReplacement = wasPlaceholder && !this.initialized.has(existing.id);
    const shouldReplace = preferReplacement ? direction !== "older" : direction === "newer";
    if (shouldReplace) {
      assertNodeDeps(raw);
      this.saveRecord(existing.id);
      overwriteRaw(existing, raw);
      this.commitGroupRefs(groupRefs);
    }
    if (wasPlaceholder && !isPlaceholder) {
      this.placeholders.delete(existing.id);
      this.initialized.delete(existing.id);
    }
  }

  private commitGroupRefs(groupRefs: readonly GroupRef[]): void {
    for (const ref of groupRefs) this.recordGroupReference(ref.groupId, ref.parentId);
  }

  /**
   * A group field may name only a group scoped to this struct.
   * A lazy placeholder may still become that group. A placeholder a
   * dependency has already read is fully loaded, so it is not exempt.
   */
  private isGroupReferenceValid(groupId: bigint, parentId: bigint): boolean {
    if (parentId === 0n || groupId === parentId) return false;
    const recorded = this.groupScopes.get(groupId);
    if (recorded !== undefined && recorded !== parentId) return false;
    const existing = this.rawNodes.get(groupId);
    if (!existing) return true;
    if (existing.which !== "struct") return false;
    if (this.placeholderHidden(groupId)) return true;
    return existing.isGroup && existing.scopeId === parentId;
  }

  /** A recorded group reference accepts only that group, scoped to that struct. */
  private isGroupScopeConsistent(raw: RawNodeRecord): boolean {
    const parentId = this.groupScopes.get(raw.id);
    if (parentId === undefined) return true;
    return raw.which === "struct" && raw.isGroup && raw.scopeId === parentId;
  }

  /** Mark a synthesized node so it matches the group reference already recorded. */
  private applyGroupScope(raw: RawNodeRecord): void {
    const parentId = this.groupScopes.get(raw.id);
    if (parentId === undefined || raw.which !== "struct") return;
    const slot = raw as { scopeId: bigint; isGroup: boolean; proto: Ptr };
    const protoMatches =
      slot.isGroup &&
      slot.scopeId === parentId &&
      slot.proto.kind === PtrKind.Struct &&
      slot.proto.getBool(224) &&
      slot.proto.getU64(16) === parentId;
    slot.scopeId = parentId;
    slot.isGroup = true;
    if (!protoMatches && slot.proto.kind === PtrKind.Struct) {
      slot.proto = rewriteGroupScope(slot.proto, parentId);
    }
  }

  private recordGroupReference(groupId: bigint, parentId: bigint): void {
    if (!this.groupScopes.has(groupId)) this.groupScopes.set(groupId, parentId);
    // C++ rewrites only a lazy placeholder. Doing so makes it a group, and the
    // following load of that group then requires the new scope to fit it.
    if (!this.placeholderHidden(groupId)) return;
    const existing = this.rawNodes.get(groupId);
    if (!existing || existing.which !== "struct") return;
    this.saveRecord(groupId);
    this.applyGroupScope(existing);
    const req = this.structSizeRequirements.get(groupId);
    const dw = Math.max(existing.dataWordCount, req?.dataWordCount ?? 0);
    const pw = Math.max(existing.pointerCount, req?.pointerCount ?? 0);
    this.requireStructSize(parentId, dw, pw);
  }

  /** Hidden until a dependency read or a real node clears the placeholder. */
  private placeholderHidden(id: bigint): boolean {
    return this.placeholders.has(id) && !this.initialized.has(id);
  }

  /**
   * C++ SchemaLoader::Impl::requireStructSize. A group may be wider than the
   * struct declared as its scope; that struct grows so the group can be used.
   * Growing a group grows its scope too, so a nested group reaches the root.
   */
  private requireStructSize(
    id: bigint,
    dataWordCount: number,
    pointerCount: number,
  ): void {
    const dw = dataWordCount & 0xffff;
    const pw = pointerCount & 0xffff;
    const prev = this.structSizeRequirements.get(id);
    if (prev) {
      if (dw > prev.dataWordCount) prev.dataWordCount = dw;
      if (pw > prev.pointerCount) prev.pointerCount = pw;
    } else {
      this.structSizeRequirements.set(id, { dataWordCount: dw, pointerCount: pw });
    }
    const loaded = this.rawNodes.get(id);
    if (!loaded || loaded.which !== "struct") return;
    const beforeData = loaded.dataWordCount;
    const beforePointers = loaded.pointerCount;
    this.saveRecord(id);
    growStruct(loaded, dw, pw);
    if (
      loaded.isGroup &&
      (loaded.dataWordCount > beforeData || loaded.pointerCount > beforePointers)
    ) {
      this.requireStructSize(loaded.scopeId, loaded.dataWordCount, loaded.pointerCount);
    }
  }

  /** Apply a recorded group size before the struct's own bounds checks. */
  private applyPendingStructSize(raw: RawNodeRecord): void {
    if (raw.which !== "struct") return;
    const req = this.structSizeRequirements.get(raw.id);
    if (!req) return;
    growStruct(raw, req.dataWordCount, req.pointerCount);
  }

  private prepareNode(raw: RawNodeRecord, isPlaceholder: boolean): GroupRef[] {
    this.applyPendingStructSize(raw);
    if (isPlaceholder) this.applyGroupScope(raw);
    const groupRefs: GroupRef[] = [];
    validateLoadedNode(
      raw,
      this.rawNodes,
      (scopeId, dataWordCount, pointerCount) => {
        this.requireStructSize(scopeId, dataWordCount, pointerCount);
      },
      (id, which) => {
        if (this.rawNodes.has(id)) return;
        // C++ `makeDep` loads the native StreamResult for a dependency on it.
        if (id === STREAM_RESULT_ID && which === "struct") {
          this.ingest(streamResultNode(), false);
          return;
        }
        this.ingest(
          placeholderNode(id, `(unknown type used by ${raw.displayName})`, which),
          true,
        );
      },
      this.isGroupScopeConsistent(raw),
      (groupId, parentId) => {
        if (!this.isGroupReferenceValid(groupId, parentId)) return false;
        groupRefs.push({ groupId, parentId });
        return true;
      },
    );
    return groupRefs;
  }

  loadCgr(input: Uint8Array | Message): void {
    const msg =
      input instanceof Message
        ? input
        : Message.fromFlat(input, {
            traversalWords: 1_073_741_824,
            depthLimit: 256,
          });
    const root = msg.root("struct");
    // A null root is an empty request, as getRoot<CodeGeneratorRequest> reads it.
    if (root.kind === PtrKind.Null) return;

    const nodesList = root.getP(0);
    if (nodesList.kind === PtrKind.List) {
      for (let i = 0; i < nodesList.listLen(); i++) {
        this.ingestReaderNode(nodesList.listGetP(i));
      }
    }

    const reqList = root.getP(1);
    if (reqList.kind === PtrKind.List) {
      for (let i = 0; i < reqList.listLen(); i++) {
        const rf = reqList.listGetP(i);
        if (rf.kind !== PtrKind.Struct) continue;
        const impList = rf.getP(1);
        const imports: RequestedFileImport[] = [];
        if (impList.kind === PtrKind.List) {
          for (let j = 0; j < impList.listLen(); j++) {
            const imp = impList.listGetP(j);
            if (imp.kind !== PtrKind.Struct) continue;
            imports.push({
              id: imp.getU64(0),
              name: imp.getText(0),
            });
          }
        }
        this.reqFiles.push({
          id: rf.getU64(0),
          filename: rf.getText(0),
          imports,
        });
      }
    }
  }

  allNodes(): Schema[] {
    const out: Schema[] = [];
    for (const id of this.rawNodes.keys()) {
      if (this.placeholderHidden(id)) continue;
      out.push(this.get(id));
    }
    return out;
  }

  requestedFiles(): readonly RequestedFileSchema[] {
    return this.reqFiles;
  }

  has(id: bigint): boolean {
    return this.rawNodes.has(id) && !this.placeholderHidden(id);
  }

  /** @internal */
  resolveBrandPtr(brandPtr: Ptr | null | undefined, parentBrand: BrandMap): BrandMap {
    if (!brandPtr || brandPtr.kind !== PtrKind.Struct) return EMPTY_BRAND;
    const scopes = brandPtr.getP(0);
    if (scopes.kind !== PtrKind.List || scopes.listLen() === 0) return EMPTY_BRAND;

    const map = new Map<bigint, readonly Type[]>();
    for (let i = 0; i < scopes.listLen(); i++) {
      const sc = scopes.listGetP(i);
      if (sc.kind !== PtrKind.Struct) continue;
      const scopeId = sc.getU64(0);
      const which = sc.getU16(8);
      if (which === 1) {
        // inherit from enclosing brand context
        const inherited = parentBrand.get(scopeId);
        if (inherited && inherited.length > 0) {
          map.set(scopeId, inherited);
        }
      } else {
        // bind explicit parameter list
        const bindList = sc.getP(0);
        if (bindList.kind !== PtrKind.List) continue;
        const bound: Type[] = [];
        for (let j = 0; j < bindList.listLen(); j++) {
          const b = bindList.listGetP(j);
          if (b.kind !== PtrKind.Struct || b.getU16(0) === 0) {
            bound.push(Type.ANY_POINTER);
          } else {
            bound.push(this.interpretType(b.getP(0), parentBrand));
          }
        }
        if (bound.length > 0) {
          map.set(scopeId, bound);
        }
      }
    }
    return map.size === 0 ? EMPTY_BRAND : map;
  }

  /** @internal */
  getWithBrandMap(id: bigint, brandMap: BrandMap): Schema {
    const raw = this.rawNodes.get(id);
    assertCapnp(
      raw !== undefined && !this.placeholderHidden(id),
      "ARG",
      `schema node 0x${id.toString(16)} is not loaded`,
    );
    const key = formatBrandKey(id, brandMap);
    let inst = this.instances.get(key);
    if (!inst) {
      switch (raw.which) {
        case "struct":
          inst = new StructSchema(this, raw, brandMap, key);
          break;
        case "enum":
          inst = new EnumSchema(this, raw, brandMap, key);
          break;
        case "interface":
          inst = new InterfaceSchema(this, raw, brandMap, key);
          break;
        case "const":
          inst = new ConstSchema(this, raw, brandMap, key);
          break;
        case "annotation":
          inst = new AnnotationSchema(this, raw, brandMap, key);
          break;
        default:
          inst = new Schema(this, raw, brandMap, key);
          break;
      }
      this.instances.set(key, inst);
    }
    return inst;
  }

  tryGet(
    id: bigint,
    brandPtr?: Ptr | null,
    parentBrand: BrandMap = EMPTY_BRAND,
  ): Schema | null {
    if (!this.has(id)) return null;
    const brandMap = this.resolveBrandPtr(brandPtr, parentBrand);
    return this.getWithBrandMap(id, brandMap);
  }

  get(
    id: bigint,
    brandPtr?: Ptr | null,
    parentBrand: BrandMap = EMPTY_BRAND,
  ): Schema {
    const brandMap = this.resolveBrandPtr(brandPtr, parentBrand);
    return this.getWithBrandMap(id, brandMap);
  }

  /**
   * @internal C++ Schema::getDependency. `brandReady` keeps an already resolved
   * brand, which group fields need because they share the parent brand.
   * A placeholder is published only after that brand resolves.
   */
  dependency(
    id: bigint,
    brandPtr: Ptr | null | undefined,
    brandMap: BrandMap,
    brandReady = false,
  ): Schema {
    const resolved = brandReady ? brandMap : this.resolveBrandPtr(brandPtr, brandMap);
    if (this.placeholders.has(id)) this.initialized.add(id);
    return this.getWithBrandMap(id, resolved);
  }

  getStruct(id: bigint): StructSchema {
    return this.get(id).asStruct();
  }

  getEnum(id: bigint): EnumSchema {
    return this.get(id).asEnum();
  }

  getInterface(id: bigint): InterfaceSchema {
    return this.get(id).asInterface();
  }

  getConst(id: bigint): ConstSchema {
    return this.get(id).asConst();
  }

  getAnnotation(id: bigint): AnnotationSchema {
    return this.get(id).asAnnotation();
  }

  /** @internal */
  interpretType(typePtr: Ptr | null | undefined, brandMap: BrandMap): Type {
    if (!typePtr || typePtr.kind !== PtrKind.Struct) {
      return Type.VOID;
    }
    const tag = typePtr.getU16(0);
    const which = TYPE_WHICH_BY_TAG[tag];
    if (!which) return Type.VOID;

    switch (tag) {
      case TypeKind.List:
        return Type.fromList(
          ListSchema.of(this.interpretType(typePtr.getP(0), brandMap)),
        );
      case TypeKind.Enum: {
        const targetId = typePtr.getU64(8);
        return Type.fromEnum(
          this.dependency(targetId, typePtr.getP(0), brandMap).asEnum(),
        );
      }
      case TypeKind.Struct: {
        const targetId = typePtr.getU64(8);
        return Type.fromStruct(
          this.dependency(targetId, typePtr.getP(0), brandMap).asStruct(),
        );
      }
      case TypeKind.Interface: {
        const targetId = typePtr.getU64(8);
        return Type.fromInterface(
          this.dependency(targetId, typePtr.getP(0), brandMap).asInterface(),
        );
      }
      case TypeKind.AnyPointer: {
        const subWhich = typePtr.getU16(8);
        if (subWhich === 0) {
          const k = ANY_POINTER_KINDS[typePtr.getU16(10)] ?? "anyKind";
          return Type.anyPointer(k);
        }
        if (subWhich === 1) {
          const paramIdx = typePtr.getU16(10);
          const scopeId = typePtr.getU64(16);
          const scopeBindings = brandMap.get(scopeId);
          if (scopeBindings) {
            return scopeBindings[paramIdx] ?? Type.ANY_POINTER;
          }
          // Unbound parameter on an unbranded generic resolves to AnyPointer,
          // matching C++ Schema::getBrandBinding.
          return Type.ANY_POINTER;
        }
        return Type.fromImplicitParameter(typePtr.getU16(10));
      }
      default:
        return Type.primitive(which);
    }
  }

  /** Look up a direct nested declaration inside `scopeId` by petname. */
  lookupChild(scopeId: bigint, name: string): bigint | null {
    const scope = this.rawNodes.get(scopeId);
    if (!scope) return null;
    for (const nn of scope.nestedNodes.get()) {
      if (nn.name === name) return nn.id;
    }
    return null;
  }

  /**
   * Resolve a type or declaration expression (such as `AddressBook`,
   * `Person.PhoneNumber`, or `Envelope(Text)`) within `fileId` (defaults to the
   * first requested file in the CGR, or searches all file scopes).
   */
  resolve(expr: string, fileId?: bigint): Schema {
    const t = this.resolveType(expr, fileId);
    if (t.isStruct()) return t.asStruct();
    if (t.isEnum()) return t.asEnum();
    if (t.isInterface()) return t.asInterface();
    throw new CapnpError("ARG", `'${expr}' does not name a declaration schema`);
  }

  resolveStruct(expr: string, fileId?: bigint): StructSchema {
    return this.resolve(expr, fileId).asStruct();
  }

  resolveType(expr: string, fileId?: bigint): Type {
    const trimmed = expr.trim();
    assertCapnp(trimmed.length > 0, "ARG", "empty type expression");

    switch (trimmed) {
      case "Void":
        return Type.VOID;
      case "Bool":
        return Type.BOOL;
      case "Int8":
        return Type.INT8;
      case "Int16":
        return Type.INT16;
      case "Int32":
        return Type.INT32;
      case "Int64":
        return Type.INT64;
      case "UInt8":
        return Type.UINT8;
      case "UInt16":
        return Type.UINT16;
      case "UInt32":
        return Type.UINT32;
      case "UInt64":
        return Type.UINT64;
      case "Float32":
        return Type.FLOAT32;
      case "Float64":
        return Type.FLOAT64;
      case "Text":
        return Type.TEXT;
      case "Data":
        return Type.DATA;
      case "AnyPointer":
        return Type.ANY_POINTER;
      case "AnyStruct":
        return Type.ANY_STRUCT;
      case "AnyList":
        return Type.ANY_LIST;
      case "Capability":
        return Type.CAPABILITY;
    }

    if (trimmed.startsWith("List(") && trimmed.endsWith(")")) {
      const inner = trimmed.slice(5, -1);
      return Type.fromList(ListSchema.of(this.resolveType(inner, fileId)));
    }

    const segments = splitQualifiedTypeExpr(trimmed);
    assertCapnp(segments.length > 0, "ARG", `invalid type expression '${expr}'`);

    let curId = this.findRootSymbol(segments[0]!.name, fileId);
    const brandAcc = new Map<bigint, readonly Type[]>();

    const applySegmentArgs = (nodeId: bigint, args: readonly string[]) => {
      if (args.length === 0) return;
      brandAcc.set(
        nodeId,
        args.map((a) => this.resolveType(a, fileId)),
      );
    };

    applySegmentArgs(curId, segments[0]!.args);

    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      const nextId = this.lookupChild(curId, seg.name);
      assertCapnp(
        nextId !== null,
        "ARG",
        `'${this.get(curId).getShortDisplayName()}' has no nested '${seg.name}'`,
      );
      curId = nextId;
      applySegmentArgs(curId, seg.args);
    }

    const resolved = this.getWithBrandMap(
      curId,
      brandAcc.size === 0 ? EMPTY_BRAND : brandAcc,
    );
    switch (resolved.which) {
      case "struct":
        return Type.fromStruct(resolved.asStruct());
      case "enum":
        return Type.fromEnum(resolved.asEnum());
      case "interface":
        return Type.fromInterface(resolved.asInterface());
      default:
        throw new CapnpError(
          "ARG",
          `'${expr}' resolves to ${resolved.which}, not a type`,
        );
    }
  }

  /** Find a top-level declaration ID (including consts and annotations) by name. */
  findRootSymbol(name: string, fileId?: bigint): bigint {
    const clean = name.startsWith(".") ? name.slice(1) : name;
    if (fileId !== undefined) {
      const hit = this.lookupChild(fileId, clean);
      assertCapnp(hit !== null, "ARG", `'${clean}' is not defined`);
      return hit;
    }
    if (this.reqFiles.length > 0) {
      for (const rf of this.reqFiles) {
        const hit = this.lookupChild(rf.id, clean);
        if (hit !== null) return hit;
      }
    }
    for (const [id, raw] of this.rawNodes) {
      if (raw.which === "file") {
        const hit = this.lookupChild(id, clean);
        if (hit !== null) return hit;
      }
    }
    for (const [id, raw] of this.rawNodes) {
      if (this.placeholderHidden(id)) continue;
      if (raw.displayName.slice(raw.displayNamePrefixLength) === clean) {
        return id;
      }
    }
    throw new CapnpError("ARG", `'${clean}' is not defined`);
  }
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "(") depth++;
    else if (ch === ")") {
      assertCapnp(depth > 0, "ARG", `unmatched ')' in '${input}'`);
      depth--;
    } else if (depth === 0 && ch === sep) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  assertCapnp(depth === 0, "ARG", `unclosed '(' in '${input}'`);
  parts.push(input.slice(start));
  return parts;
}

function splitQualifiedTypeExpr(
  expr: string,
): Array<{ name: string; args: string[] }> {
  const clean = expr.startsWith(".") ? expr.slice(1) : expr;
  const rawSegs = splitTopLevel(clean, ".");
  return rawSegs.map((raw) => {
    const s = raw.trim();
    const open = s.indexOf("(");
    if (open < 0) {
      assertCapnp(/^[A-Za-z_][A-Za-z0-9_]*$/.test(s), "ARG", `bad type name '${s}'`);
      return { name: s, args: [] };
    }
    assertCapnp(s.endsWith(")"), "ARG", `malformed type segment '${s}'`);
    const name = s.slice(0, open).trim();
    assertCapnp(
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name),
      "ARG",
      `bad type name '${name}'`,
    );
    const inner = s.slice(open + 1, -1).trim();
    const args = inner.length === 0 ? [] : splitTopLevel(inner, ",").map((a) => a.trim());
    return { name, args };
  });
}

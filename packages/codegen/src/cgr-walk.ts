/**
 * Walk framed CodeGeneratorRequest (schema.capnp).
 * Offsets match capnp-fortran capnp_schema.f90 / capnp compile -ocapnp schema.capnp.
 *
 * CodeGeneratorRequest: 0 data words, 4 pointers
 *   ptr0 nodes : List(Node)
 *   ptr1 requestedFiles : List(RequestedFile)
 *   ptr2 capnpVersion
 *   ptr3 sourceInfo
 *
 * Node: 6 data words, 6 ptrs
 *   id u64 @0; displayNamePrefixLength u32 @8; which u16 @12; scopeId u64 @16
 *   displayName Text ptr0; nestedNodes ptr1; annotations ptr2
 *   struct: dataWordCount u16 @14, pointerCount u16 @24, isGroup bool bit224,
 *           discriminantCount u16 @30, discriminantOffset u32 @32, fields List ptr3
 *   enum: enumerants List ptr3
 *   interface: methods List ptr3, superclasses ptr4
 *
 * Method: 3 data words, 5 ptrs
 *   codeOrder u16 @0; paramStructType u64 @8; resultStructType u64 @16
 *   name Text ptr0; annotations ptr1; paramBrand ptr2; resultBrand ptr3
 *   implicitParameters ptr4
 *
 * Field: 3 data words, 4 ptrs
 *   codeOrder u16 @0; discriminantValue u16 @2 (default 0xffff, wire XOR);
 *   which u16 @8 (slot=0/group=1); slot.offset u32 @4; group.typeId u64 @16
 *   name Text ptr0; annotations ptr1; slot.type ptr2; slot.defaultValue ptr3
 *   slot.hadExplicitDefault :Bool bit 128 (data; schema.capnp Field.slot @10)
 *
 * Type: which u16 @0; list.elementType ptr0; enum/struct/interface typeId u64 @8
 *
 * Value: which u16 @0; scalar payload in data / text-data at ptr0 (schema.capnp)
 *
 * RequestedFile: 1 data word (id u64), 2+ pointers
 *   ptr0 filename : Text
 *   ptr1 imports : List(Import)
 * Import: 1 data word (id u64), ptr0 name : Text
 */

import {
  PtrKind,
  ElemSize,
  WireKind,
  WORD_BYTES,
  loadU32,
  loadU64,
  wpKind,
  wpOffset,
  wpStructDwords,
  wpStructPwords,
  wpListEsize,
  wpListCount,
  MessageBuilder,
  deepCopyPtrToSlot,
} from "@haozeke/capnp";
import type { Ptr } from "@haozeke/capnp";

const DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

// ---------------------------------------------------------------------------
// Rich AST types (schema.capnp Node / Field / Type / Enumerant)
// ---------------------------------------------------------------------------

/** Node union tags (u16 at data byte 12). */
export const NODE_FILE = 0;
export const NODE_STRUCT = 1;
export const NODE_ENUM = 2;
export const NODE_INTERFACE = 3;
export const NODE_CONST = 4;
export const NODE_ANNOTATION = 5;

export type NodeWhichName =
  | "file"
  | "struct"
  | "enum"
  | "interface"
  | "const"
  | "annotation";

const NODE_WHICH_NAMES: readonly NodeWhichName[] = [
  "file",
  "struct",
  "enum",
  "interface",
  "const",
  "annotation",
] as const;

/** Field union tags (u16 at data byte 8). */
export const FIELD_SLOT = 0;
export const FIELD_GROUP = 1;

/** Type union tags (u16 at data byte 0). */
export const TYPE_VOID = 0;
export const TYPE_BOOL = 1;
export const TYPE_INT8 = 2;
export const TYPE_INT16 = 3;
export const TYPE_INT32 = 4;
export const TYPE_INT64 = 5;
export const TYPE_UINT8 = 6;
export const TYPE_UINT16 = 7;
export const TYPE_UINT32 = 8;
export const TYPE_UINT64 = 9;
export const TYPE_FLOAT32 = 10;
export const TYPE_FLOAT64 = 11;
export const TYPE_TEXT = 12;
export const TYPE_DATA = 13;
export const TYPE_LIST = 14;
export const TYPE_ENUM = 15;
export const TYPE_STRUCT = 16;
export const TYPE_INTERFACE = 17;
export const TYPE_ANY_POINTER = 18;

/** Type.anyPointer union tags (schema.capnp). */
export const ANY_POINTER_UNCONSTRAINED = 0;
export const ANY_POINTER_PARAMETER = 1;
export const ANY_POINTER_IMPLICIT_METHOD_PARAMETER = 2;

/** Type.anyPointer.unconstrained.anyKind enum values. */
export const ANY_KIND_ANY_POINTER = 0;
export const ANY_KIND_STRUCT = 1;
export const ANY_KIND_LIST = 2;
export const ANY_KIND_CAPABILITY = 3;

export type TypeWhichName =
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

const TYPE_WHICH_NAMES: readonly TypeWhichName[] = [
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
] as const;

/** Field.noDiscriminant — not a union member (schema.capnp default 0xffff). */
export const NO_DISCRIMINANT = 0xffff;

export type AnyKindName =
  | "anyPointer"
  | "struct"
  | "list"
  | "capability";

export type AnyPointerConstraintAst =
  | {
      which: "unconstrained";
      anyKind: AnyKindName;
    }
  | {
      which: "parameter";
      scopeId: bigint;
      parameterIndex: number;
    }
  | {
      which: "implicitMethodParameter";
      parameterIndex: number;
    };

export type BrandScopeAst = {
  scopeId: bigint;
  which: "bind" | "inherit";
  bind?: Array<TypeAst | null>;
};

export type BrandAst = {
  scopes: BrandScopeAst[];
};

/** Decoded Cap'n Proto Type (recursive for list). */
export type TypeAst =
  | {
      which: Exclude<
        TypeWhichName,
        "list" | "enum" | "struct" | "interface" | "anyPointer"
      >;
    }
  | { which: "list"; elementType: TypeAst }
  | { which: "enum"; typeId: bigint; brand?: BrandAst }
  | { which: "struct"; typeId: bigint; brand?: BrandAst }
  | { which: "interface"; typeId: bigint; brand?: BrandAst }
  | { which: "anyPointer"; constraint: AnyPointerConstraintAst };

/**
 * Decoded schema.capnp Value (scalar + text/data only for v1 walk).
 * Pointer/list/struct/anyPointer defaults are recorded as `{ which }` without payload.
 */
export type ValueAst =
  | { which: "void" }
  | { which: "bool"; value: boolean }
  | {
      which:
        | "int8"
        | "int16"
        | "int32"
        | "uint8"
        | "uint16"
        | "uint32"
        | "enum";
      value: number;
    }
  | { which: "int64" | "uint64"; value: bigint }
  | { which: "float32" | "float64"; value: number }
  | {
      which: "text";
      /** Decoded as UTF-8, with U+FFFD for invalid sequences. */
      value: string;
      /** The bytes of the schema value without the NUL. */
      bytes?: Uint8Array;
    }
  | { which: "data"; value: Uint8Array }
  | {
      which:
        | "list"
        | "struct"
        | "interface"
        | "anyPointer";
      pointerBytes?: number[];
    };

/** One applied annotation, id plus the decoded value. */
export type AppliedAnnotation = {
  id: bigint;
  value: ValueAst;
};

/** One struct field (slot or group). */
export type FieldAst = {
  name: string;
  codeOrder: number;
  /** Union discriminant arm, or NO_DISCRIMINANT (0xffff) if not in a union. */
  discriminant: number;
  /** Present when field.which == slot. */
  slot?: {
    /** Offset in units of the field's own size (bits for Bool, ptr slots for pointers). */
    offset: number;
    type: TypeAst;
    /** schema.capnp Field.slot.defaultValue (always present on wire; often zero). */
    defaultValue?: ValueAst;
    /** Field.slot.hadExplicitDefault (@10). */
    hadExplicitDefault?: boolean;
  };
  /** Present when field.which == group. */
  group?: {
    typeId: bigint;
  };
  /** Annotations applied to this field. */
  appliedAnnotations?: AppliedAnnotation[];
};

/** One enum member. */
export type EnumerantAst = {
  name: string;
  codeOrder: number;
  appliedAnnotations?: AppliedAnnotation[];
};

/** NestedNode entry (name + id). */
export type NestedNodeAst = {
  name: string;
  id: bigint;
};

/** Struct-specific Node payload. */
export type StructNodeAst = {
  dataWordCount: number;
  pointerCount: number;
  isGroup: boolean;
  discriminantCount: number;
  /** Discriminant offset in multiples of 16 bits (schema.capnp). */
  discriminantOffset: number;
  fields: FieldAst[];
};

/** Full Node from CodeGeneratorRequest.nodes. */
export type NodeAst = {
  id: bigint;
  displayName: string;
  displayNamePrefixLength: number;
  scopeId: bigint;
  which: NodeWhichName;
  whichTag: number;
  nestedNodes: NestedNodeAst[];
  /** Generic parameter names from Node.parameters. */
  parameters?: string[];
  /** Set when which === "struct". */
  struct?: StructNodeAst;
  /** Set when which === "enum". */
  enumerants?: EnumerantAst[];
  /** Set when which === "interface". */
  methods?: MethodAst[];
  /** Interface superclasses, in declaration order. */
  superclasses?: SuperclassAst[];
  /** Annotations applied to this node. */
  appliedAnnotations?: AppliedAnnotation[];
  /** Set when which === "const". */
  const?: {
    type: TypeAst;
    value: ValueAst;
  };
  /** Set when which === "annotation". */
  annotation?: {
    type: TypeAst;
    /** Raw target bitmask from schema.capnp Node.annotation.targets*. */
    targetsMask: number;
  };
};

/** One method on an interface node. */
export type MethodAst = {
  name: string;
  /** Position in the method list. This is the RPC method id. */
  ordinal: number;
  codeOrder?: number;
  paramStructType: bigint;
  resultStructType: bigint;
  paramBrand?: BrandAst;
  resultBrand?: BrandAst;
  /** Method.implicitParameters names, in declaration order. */
  implicitParameters?: string[];
  /** True when the result type is `stream.capnp:StreamResult`. */
  streaming?: boolean;
  /** Annotations applied to this method. */
  appliedAnnotations?: AppliedAnnotation[];
};

/** One interface superclass. */
export type SuperclassAst = {
  id: bigint;
  brand?: BrandAst;
};

/** One `RequestedFile.imports` entry: the file id and the name this file used. */
export type RequestedFileImportAst = {
  id: bigint;
  name: string;
};

export type RequestedFileAst = {
  id: bigint;
  filename: string;
  /** Imports named by this requested file. Absent on hand-built graphs. */
  imports?: RequestedFileImportAst[];
};

/** Full decoded CodeGeneratorRequest graph (nodes + requested files). */
export type CgrAst = {
  nodes: NodeAst[];
  requestedFiles: RequestedFileAst[];
};

export type CgrSummary = {
  nodeCount: number;
  requestedFileCount: number;
  /** Paths from requestedFiles[i].filename (may be empty if unreadable). */
  requestedFilenames: string[];
};

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Prefer Message.fromFlat when the wire reader module is present;
 * otherwise hand-offset walk of the same CGR layout.
 */
export async function summarizeCgr(bytes: Uint8Array): Promise<CgrSummary> {
  try {
    const ast = await walkCgr(bytes);
    return summaryFromAst(ast);
  } catch (primary) {
    try {
      return summarizeViaHandWalk(bytes);
    } catch {
      throw primary;
    }
  }
}

/** Derive the thin count summary from a full AST. */
export function summaryFromAst(ast: CgrAst): CgrSummary {
  return {
    nodeCount: ast.nodes.length,
    requestedFileCount: ast.requestedFiles.length,
    requestedFilenames: ast.requestedFiles.map((f) => f.filename),
  };
}

/**
 * Full CodeGeneratorRequest walk: all nodes with struct fields, types,
 * enumerants. Uses Message.fromFlat (far pointers, multi-segment).
 */
export async function walkCgr(bytes: Uint8Array): Promise<CgrAst> {
  const { Message } = await import("@haozeke/capnp");
  // Schema graphs are deep and wide, so both budgets are raised at open
  // rather than mutated afterwards: depthLimit is readonly on Message.
  const msg = Message.fromFlat(bytes, {
    traversalWords: 1_073_741_824,
    depthLimit: 256,
  });

  const root = msg.root();
  if (root.kind !== PtrKind.Struct) {
    throw new Error("CGR: root is not a struct");
  }

  const nodesList = root.getp(0);
  const reqFiles = root.getp(1);
  const nodes: NodeAst[] = [];
  if (nodesList.kind === PtrKind.List) {
    for (let i = 0; i < nodesList.listLen(); i++) {
      nodes.push(decodeNode(nodesList.listGetp(i)));
    }
  }

  const requestedFiles: RequestedFileAst[] = [];
  if (reqFiles.kind === PtrKind.List) {
    for (let i = 0; i < reqFiles.listLen(); i++) {
      const rf = reqFiles.listGetp(i);
      if (rf.kind !== PtrKind.Struct) {
        requestedFiles.push({ id: 0n, filename: "", imports: [] });
        continue;
      }
      const imports: RequestedFileImportAst[] = [];
      const impList = rf.getp(1);
      if (impList.kind === PtrKind.List) {
        for (let j = 0; j < impList.listLen(); j++) {
          const imp = impList.listGetp(j);
          if (imp.kind !== PtrKind.Struct) continue;
          imports.push({ id: imp.getU64(0), name: imp.getText(0) });
        }
      }
      requestedFiles.push({
        id: rf.getU64(0),
        filename: rf.getText(0),
        imports,
      });
    }
  }

  return { nodes, requestedFiles };
}

async function summarizeViaMessage(bytes: Uint8Array): Promise<CgrSummary> {
  return summaryFromAst(await walkCgr(bytes));
}

// Keep export for callers that want the Message-only summary path name.
export { summarizeViaMessage };

// ---------------------------------------------------------------------------
// Node / Field / Type decode (Message Ptr path)
// ---------------------------------------------------------------------------

function nodeWhichName(tag: number): NodeWhichName {
  return NODE_WHICH_NAMES[tag] ?? "file";
}

function typeWhichName(tag: number): TypeWhichName {
  return TYPE_WHICH_NAMES[tag] ?? "void";
}

function anyKindName(tag: number): AnyKindName {
  switch (tag) {
    case ANY_KIND_STRUCT:
      return "struct";
    case ANY_KIND_LIST:
      return "list";
    case ANY_KIND_CAPABILITY:
      return "capability";
    default:
      return "anyPointer";
  }
}

function decodeBrandBindings(list: Ptr): Array<TypeAst | null> {
  if (list.kind !== PtrKind.List) return [];
  const out: Array<TypeAst | null> = [];
  for (let i = 0; i < list.listLen(); i++) {
    const b = list.listGetp(i);
    if (b.kind !== PtrKind.Struct) {
      out.push(null);
      continue;
    }
    // Brand.Binding union: unbound @0, type @1.
    const which = b.getU16(0);
    if (which === 1) {
      out.push(decodeType(b.getp(0)));
    } else {
      out.push(null);
    }
  }
  return out;
}

function decodeBrand(brand: Ptr): BrandAst | undefined {
  if (brand.kind !== PtrKind.Struct) return undefined;
  const scopes = brand.getp(0);
  if (scopes.kind !== PtrKind.List) return undefined;
  const out: BrandScopeAst[] = [];
  for (let i = 0; i < scopes.listLen(); i++) {
    const s = scopes.listGetp(i);
    if (s.kind !== PtrKind.Struct) continue;
    // Brand.Scope union: bind @0, inherit @1.
    const which = s.getU16(8);
    if (which === 1) {
      out.push({
        scopeId: s.getU64(0),
        which: "inherit",
      });
      continue;
    }
    out.push({
      scopeId: s.getU64(0),
      which: "bind",
      bind: decodeBrandBindings(s.getp(0)),
    });
  }
  return out.length > 0 ? { scopes: out } : undefined;
}

function decodeType(t: Ptr): TypeAst {
  if (t.kind !== PtrKind.Struct) {
    return { which: "void" };
  }
  const tag = t.getU16(0);
  const which = typeWhichName(tag);
  if (which === "list") {
    return { which: "list", elementType: decodeType(t.getp(0)) };
  }
  if (which === "enum" || which === "struct" || which === "interface") {
    return { which, typeId: t.getU64(8), brand: decodeBrand(t.getp(0)) };
  }
  if (which === "anyPointer") {
    const anyTag = t.getU16(8);
    if (anyTag === ANY_POINTER_PARAMETER) {
      return {
        which,
        constraint: {
          which: "parameter",
          scopeId: t.getU64(16),
          parameterIndex: t.getU16(10),
        },
      };
    }
    if (anyTag === ANY_POINTER_IMPLICIT_METHOD_PARAMETER) {
      return {
        which,
        constraint: {
          which: "implicitMethodParameter",
          parameterIndex: t.getU16(10),
        },
      };
    }
    return {
      which,
      constraint: {
        which: "unconstrained",
        anyKind: anyKindName(t.getU16(10)),
      },
    };
  }
  return { which };
}

/**
 * Decode schema.capnp Value for Field.slot.defaultValue.
 * Layout mirrors Type tags; scalar payload lives in the data section / ptr0.
 */
function decodeValue(v: Ptr): ValueAst {
  if (v.kind !== PtrKind.Struct) {
    return { which: "void" };
  }
  const tag = v.getU16(0);
  // Value which tags match Type for void..anyPointer (schema.capnp).
  switch (tag) {
    case TYPE_VOID:
      return { which: "void" };
    case TYPE_BOOL:
      return { which: "bool", value: v.getBool(16) };
    case TYPE_INT8:
      return { which: "int8", value: (v.getU8(2) << 24) >> 24 };
    case TYPE_INT16:
      return { which: "int16", value: (v.getU16(2) << 16) >> 16 };
    case TYPE_INT32:
      return { which: "int32", value: v.getU32(4) | 0 };
    case TYPE_INT64:
      return { which: "int64", value: BigInt.asIntN(64, v.getU64(8)) };
    case TYPE_UINT8:
      return { which: "uint8", value: v.getU8(2) };
    case TYPE_UINT16:
      return { which: "uint16", value: v.getU16(2) };
    case TYPE_UINT32:
      return { which: "uint32", value: v.getU32(4) >>> 0 };
    case TYPE_UINT64:
      return { which: "uint64", value: v.getU64(8) };
    case TYPE_FLOAT32:
      // Value.float32 is IEEE bits at byte 4; return the float, not the bits.
      return { which: "float32", value: v.getF32(4) };
    case TYPE_FLOAT64:
      return { which: "float64", value: v.getF64(8) };
    case TYPE_TEXT:
      return { which: "text", value: v.getText(0), bytes: v.getTextBytes(0).slice() };
    case TYPE_DATA:
      return { which: "data", value: v.getData(0) };
    case TYPE_ENUM:
      return { which: "enum", value: v.getU16(2) };
    case TYPE_LIST:
      return { which: "list", pointerBytes: materializePointerValue(v.getp(0)) };
    case TYPE_STRUCT:
      return { which: "struct", pointerBytes: materializePointerValue(v.getp(0)) };
    case TYPE_INTERFACE:
      return {
        which: "interface",
        pointerBytes: materializePointerValue(v.getp(0)),
      };
    case TYPE_ANY_POINTER:
      return {
        which: "anyPointer",
        pointerBytes: materializePointerValue(v.getp(0)),
      };
    default:
      return { which: "void" };
  }
}

function materializePointerValue(ptr: Ptr): number[] | undefined {
  if (ptr.kind === PtrKind.Null) return undefined;
  const b = new MessageBuilder({ forceSingle: true });
  deepCopyPtrToSlot(b, b.rootSlot(), ptr, 0);
  return Array.from(b.toFlat());
}

function decodeField(f: Ptr): FieldAst {
  const name = f.kind === PtrKind.Struct ? f.getText(0) : "";
  const codeOrder = f.getU16(0);
  // discriminantValue default is 0xffff; Cap'n Proto stores wire XOR default.
  const discriminant = (f.getU16(2) ^ NO_DISCRIMINANT) & 0xffff;
  const which = f.getU16(8);
  if (which === FIELD_GROUP) {
    return {
      name,
      codeOrder,
      discriminant,
      group: { typeId: f.getU64(16) },
      appliedAnnotations: decodeAnnotations(f.getp(1)),
    };
  }
  // slot (default). type = ptr2, defaultValue = ptr3; hadExplicitDefault @ bit 128.
  return {
    name,
    codeOrder,
    discriminant,
    slot: {
      offset: f.getU32(4) >>> 0,
      type: decodeType(f.getp(2)),
      defaultValue: decodeValue(f.getp(3)),
      hadExplicitDefault: f.getBool(128),
    },
    appliedAnnotations: decodeAnnotations(f.getp(1)),
  };
}

function decodeNestedNodes(list: Ptr): NestedNodeAst[] {
  if (list.kind !== PtrKind.List) return [];
  const out: NestedNodeAst[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    const nn = list.listGetp(i);
    out.push({
      name: nn.kind === PtrKind.Struct ? nn.getText(0) : "",
      id: nn.kind === PtrKind.Struct ? nn.getU64(0) : 0n,
    });
  }
  return out;
}

function decodeParameters(list: Ptr): string[] {
  if (list.kind !== PtrKind.List) return [];
  const out: string[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    const p = list.listGetp(i);
    out.push(p.kind === PtrKind.Struct ? p.getText(0) : "");
  }
  return out;
}

/**
 * An interface's methods, in ordinal order. The ordinal is the list
 * index: schema.capnp assigns method @N by position, and that number is
 * what a Call carries as methodId.
 */
function decodeMethods(list: Ptr): MethodAst[] {
  const out: MethodAst[] = [];
  if (list.kind !== PtrKind.List) return out;
  for (let i = 0; i < list.listLen(); i++) {
    const m = list.listGetP(i);
    out.push({
      name: m.getText(0),
      ordinal: i,
      codeOrder: m.getU16(0),
      paramStructType: m.getU64(8),
      resultStructType: m.getU64(16),
      paramBrand: decodeBrand(m.getp(2)),
      resultBrand: decodeBrand(m.getp(3)),
      implicitParameters: decodeParameters(m.getp(4)),
      streaming: m.getU64(16) === 0x995f9a3377c0b16en,
      appliedAnnotations: decodeAnnotations(m.getp(1)),
    });
  }
  return out;
}

function decodeAnnotations(list: Ptr): AppliedAnnotation[] {
  if (list.kind !== PtrKind.List) return [];
  const out: AppliedAnnotation[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    const a = list.listGetP(i);
    if (a.kind !== PtrKind.Struct) continue;
    const valuePtr = a.getP(0);
    out.push({
      id: a.getU64(0),
      value: valuePtr.kind === PtrKind.Null ? { which: "void" } : decodeValue(valuePtr),
    });
  }
  return out;
}

function decodeSuperclasses(list: Ptr): SuperclassAst[] {
  if (list.kind !== PtrKind.List) return [];
  const out: SuperclassAst[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    const s = list.listGetP(i);
    if (s.kind !== PtrKind.Struct) continue;
    out.push({ id: s.getU64(0), brand: decodeBrand(s.getP(0)) });
  }
  return out;
}

function decodeEnumerants(list: Ptr): EnumerantAst[] {
  if (list.kind !== PtrKind.List) return [];
  const out: EnumerantAst[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    const e = list.listGetp(i);
    out.push({
      name: e.kind === PtrKind.Struct ? e.getText(0) : "",
      codeOrder: e.kind === PtrKind.Struct ? e.getU16(0) : 0,
      appliedAnnotations: e.kind === PtrKind.Struct ? decodeAnnotations(e.getp(1)) : [],
    });
  }
  return out;
}

function decodeStructFields(list: Ptr): FieldAst[] {
  if (list.kind !== PtrKind.List) return [];
  const out: FieldAst[] = [];
  for (let i = 0; i < list.listLen(); i++) {
    out.push(decodeField(list.listGetp(i)));
  }
  return out;
}

/** Twelve Node.annotation target flags, targetsFile in the low bit. */
function annotationTargetsMask(n: Ptr): number {
  let mask = 0;
  for (let bit = 0; bit < 12; bit++) {
    if (n.getBool(112 + bit)) mask |= 1 << bit;
  }
  return mask >>> 0;
}

function decodeNode(n: Ptr): NodeAst {
  if (n.kind !== PtrKind.Struct) {
    return {
      id: 0n,
      displayName: "",
      displayNamePrefixLength: 0,
      scopeId: 0n,
      which: "file",
      whichTag: 0,
      nestedNodes: [],
    };
  }

  const whichTag = n.getU16(12);
  const which = nodeWhichName(whichTag);
  const base: NodeAst = {
    id: n.getU64(0),
    displayName: n.getText(0),
    displayNamePrefixLength: n.getU32(8) >>> 0,
    scopeId: n.getU64(16),
    which,
    whichTag,
    nestedNodes: decodeNestedNodes(n.getp(1)),
    parameters: decodeParameters(n.getp(5)),
    appliedAnnotations: decodeAnnotations(n.getp(2)),
  };

  if (which === "struct") {
    base.struct = {
      dataWordCount: n.getU16(14),
      pointerCount: n.getU16(24),
      isGroup: n.getBool(224),
      discriminantCount: n.getU16(30),
      discriminantOffset: n.getU32(32) >>> 0,
      fields: decodeStructFields(n.getp(3)),
    };
  } else if (which === "enum") {
    base.enumerants = decodeEnumerants(n.getp(3));
  } else if (which === "interface") {
    base.methods = decodeMethods(n.getp(3));
    base.superclasses = decodeSuperclasses(n.getp(4));
  } else if (which === "const") {
    base.const = {
      type: decodeType(n.getp(3)),
      value: decodeValue(n.getp(4)),
    };
  } else if (which === "annotation") {
    base.annotation = {
      type: decodeType(n.getp(3)),
      // schema.capnp Node.annotation targetsFile@19 .. targetsAnnotation@30
      // are bools at data bits 112..123 (capnp 1.6.1 schema.capnp.h).
      // Bit 0 of the mask is targetsFile. displayNamePrefixLength also lives
      // at byte 8 and must not be reused here.
      targetsMask: annotationTargetsMask(n),
    };
  }

  return base;
}

// ---------------------------------------------------------------------------
// Pretty-print (human walk dump)
// ---------------------------------------------------------------------------

function formatBrand(brand: BrandAst | undefined): string {
  if (!brand || brand.scopes.length === 0) return "";
  const scopes = brand.scopes
    .map((s) => {
      if (s.which === "inherit") {
        return `scope(0x${s.scopeId.toString(16)}):inherit`;
      }
      const binds = (s.bind ?? [])
        .map((b) => (b ? formatType(b) : "_"))
        .join(", ");
      return `scope(0x${s.scopeId.toString(16)}):[${binds}]`;
    })
    .join("; ");
  return ` brand{${scopes}}`;
}

/** Format a TypeAst as a short schema-like string. */
export function formatType(t: TypeAst): string {
  switch (t.which) {
    case "list":
      return `List(${formatType(t.elementType)})`;
    case "enum":
      return `Enum(0x${t.typeId.toString(16)})${formatBrand(t.brand)}`;
    case "struct":
      return `Struct(0x${t.typeId.toString(16)})${formatBrand(t.brand)}`;
    case "interface":
      return `Interface(0x${t.typeId.toString(16)})${formatBrand(t.brand)}`;
    case "anyPointer":
      switch (t.constraint.which) {
        case "unconstrained":
          return t.constraint.anyKind === "anyPointer"
            ? "AnyPointer"
            : `AnyPointer(${t.constraint.anyKind})`;
        case "parameter":
          return (
            `AnyPointer(parameter scope=0x${t.constraint.scopeId.toString(16)}` +
            ` index=${t.constraint.parameterIndex})`
          );
        case "implicitMethodParameter":
          return `AnyPointer(implicitMethodParameter index=${t.constraint.parameterIndex})`;
        default:
          return "AnyPointer";
      }
    default:
      return t.which;
  }
}

/** Multi-line dump of one node (id, displayName, which, fields/enumerants). */
export function formatNode(node: NodeAst): string {
  const lines: string[] = [];
  lines.push(
    `${node.which} 0x${node.id.toString(16)} ${node.displayName}`,
  );
  if (node.parameters && node.parameters.length > 0) {
    lines.push(`  parameters=${node.parameters.join(",")}`);
  }
  if (node.struct) {
    const s = node.struct;
    lines.push(
      `  dataWordCount=${s.dataWordCount} pointerCount=${s.pointerCount}` +
        ` isGroup=${s.isGroup} discriminantCount=${s.discriminantCount}` +
        ` discriminantOffset=${s.discriminantOffset}`,
    );
    for (const f of s.fields) {
      const disc =
        f.discriminant === NO_DISCRIMINANT
          ? "none"
          : String(f.discriminant);
      if (f.slot) {
        lines.push(
          `  field ${f.name} codeOrder=${f.codeOrder} discriminant=${disc}` +
            ` slot offset=${f.slot.offset} type=${formatType(f.slot.type)}`,
        );
      } else if (f.group) {
        lines.push(
          `  field ${f.name} codeOrder=${f.codeOrder} discriminant=${disc}` +
            ` group typeId=0x${f.group.typeId.toString(16)}`,
        );
      } else {
        lines.push(
          `  field ${f.name} codeOrder=${f.codeOrder} discriminant=${disc}`,
        );
      }
    }
  }
  if (node.enumerants) {
    for (let i = 0; i < node.enumerants.length; i++) {
      const e = node.enumerants[i]!;
      lines.push(`  enumerant ${i} ${e.name} codeOrder=${e.codeOrder}`);
    }
  }
  if (node.const) {
    lines.push(
      `  const type=${formatType(node.const.type)} value=${node.const.value.which}`,
    );
  }
  if (node.annotation) {
    lines.push(
      `  annotation type=${formatType(node.annotation.type)} targetsMask=${node.annotation.targetsMask}`,
    );
  }
  return lines.join("\n");
}

/** Full multi-line walk dump for a CGR AST. */
export function formatCgrAst(ast: CgrAst): string {
  const lines: string[] = [];
  lines.push(
    `CodeGeneratorRequest nodes=${ast.nodes.length} requestedFiles=${ast.requestedFiles.length}`,
  );
  for (const rf of ast.requestedFiles) {
    lines.push(`  requested 0x${rf.id.toString(16)} ${rf.filename}`);
  }
  for (const n of ast.nodes) {
    lines.push(formatNode(n));
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Hand-offset walk (schema.capnp CodeGeneratorRequest layout) — summary only
// ---------------------------------------------------------------------------

/** Parse stream framing; return segment byte slices (views into `bytes`). */
export function parseFramedSegments(bytes: Uint8Array): Uint8Array[] {
  if (bytes.length < 8) {
    throw new Error("CGR framing: buffer too short for segment table");
  }
  const segCount = loadU32(bytes, 0) + 1;
  if (segCount < 1 || segCount > 512) {
    throw new Error(`CGR framing: absurd segment count ${segCount}`);
  }
  const tableBytes = 4 + 4 * segCount;
  const headerBytes = (tableBytes + 7) & ~7;
  if (bytes.length < headerBytes) {
    throw new Error("CGR framing: truncated segment table");
  }
  const segs: Uint8Array[] = [];
  let pos = headerBytes;
  for (let i = 0; i < segCount; i++) {
    const words = loadU32(bytes, 4 + 4 * i);
    const nbytes = words * WORD_BYTES;
    if (pos + nbytes > bytes.length) {
      throw new Error(`CGR framing: segment ${i} overruns buffer`);
    }
    segs.push(bytes.subarray(pos, pos + nbytes));
    pos += nbytes;
  }
  return segs;
}

function readWord(seg: Uint8Array, byteOff: number): bigint {
  if (byteOff < 0 || byteOff + 8 > seg.length) {
    throw new Error(`CGR walk: word read OOB at ${byteOff}`);
  }
  return loadU64(seg, byteOff);
}

function nearBody(seg: Uint8Array, ptrByteOff: number, word: bigint): number {
  const kind = wpKind(word);
  if (kind === WireKind.Far || kind === WireKind.Cap) {
    throw new Error(`CGR walk: unsupported pointer kind ${kind} (far/cap)`);
  }
  if (word === 0n) {
    throw new Error("CGR walk: null pointer");
  }
  const off = wpOffset(word);
  return ptrByteOff + WORD_BYTES + off * WORD_BYTES;
}

function listLenHand(seg: Uint8Array, ptrByteOff: number, word: bigint): number {
  if (wpKind(word) !== WireKind.List) {
    throw new Error(`CGR walk: expected list pointer, got kind ${wpKind(word)}`);
  }
  const esize = wpListEsize(word);
  if (esize === ElemSize.Composite) {
    const body = nearBody(seg, ptrByteOff, word);
    const tag = readWord(seg, body);
    return Number((tag >> 2n) & 0x3fffffffn);
  }
  return wpListCount(word);
}

export function readTextHand(seg: Uint8Array, ptrByteOff: number, word: bigint): string {
  if (word === 0n) return "";
  if (wpKind(word) !== WireKind.List) {
    throw new Error("CGR walk: Text is not a list pointer");
  }
  if (wpListEsize(word) !== ElemSize.Byte) {
    throw new Error("CGR walk: Text esize != byte");
  }
  const count = wpListCount(word);
  const body = nearBody(seg, ptrByteOff, word);
  if (body < 0 || body + count > seg.length) {
    throw new Error("CGR walk: Text overruns segment");
  }
  if (count === 0 || seg[body + count - 1] !== 0) {
    throw new Error("CGR walk: Text pointer is not NUL-terminated");
  }
  return DECODER.decode(seg.subarray(body, body + count - 1));
}

/** Single-segment near-pointer hand walk of CGR (counts + filenames only). */
export function summarizeViaHandWalk(bytes: Uint8Array): CgrSummary {
  const segs = parseFramedSegments(bytes);
  const seg0 = segs[0];
  if (!seg0 || seg0.length < WORD_BYTES) {
    throw new Error("CGR walk: empty segment 0");
  }

  const rootWord = readWord(seg0, 0);
  if (wpKind(rootWord) !== WireKind.Struct) {
    throw new Error(`CGR walk: root is not a struct (kind ${wpKind(rootWord)})`);
  }
  const rootBody = nearBody(seg0, 0, rootWord);
  const dwords = wpStructDwords(rootWord);
  const pwords = wpStructPwords(rootWord);
  if (pwords < 2) {
    throw new Error(`CGR walk: root has only ${pwords} pointers`);
  }
  const ptrBase = rootBody + dwords * WORD_BYTES;

  const nodesWord = readWord(seg0, ptrBase + 0 * WORD_BYTES);
  const reqWord = readWord(seg0, ptrBase + 1 * WORD_BYTES);

  const nodeCount =
    nodesWord === 0n ? 0 : listLenHand(seg0, ptrBase + 0 * WORD_BYTES, nodesWord);
  const requestedFileCount =
    reqWord === 0n ? 0 : listLenHand(seg0, ptrBase + 1 * WORD_BYTES, reqWord);

  const requestedFilenames: string[] = [];
  if (reqWord !== 0n && requestedFileCount > 0) {
    const listBody = nearBody(seg0, ptrBase + 1 * WORD_BYTES, reqWord);
    const tag = readWord(seg0, listBody);
    const elemDw = wpStructDwords(tag);
    const elemPw = wpStructPwords(tag);
    const elemBytes = (elemDw + elemPw) * WORD_BYTES;
    const firstElem = listBody + WORD_BYTES;
    for (let i = 0; i < requestedFileCount; i++) {
      const elemOff = firstElem + i * elemBytes;
      const fnamePtrOff = elemOff + elemDw * WORD_BYTES;
      try {
        const fw = readWord(seg0, fnamePtrOff);
        requestedFilenames.push(readTextHand(seg0, fnamePtrOff, fw));
      } catch {
        requestedFilenames.push("");
      }
    }
  }

  return { nodeCount, requestedFileCount, requestedFilenames };
}

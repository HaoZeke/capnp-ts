import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  CapnpError,
  Message,
  MessageBuilder,
  NO_DISCRIMINANT,
  SchemaLoader,
  SchemaNodeKind,
  type StructBuilder,
  TypeKind,
} from "../src/index.ts";

// Each case is a CodeGeneratorRequest whose nodes load in order, as the
// schema-load oracle loads them with C++ 1.6.1 SchemaLoader::load. The
// expected text is the C++ exception description, from the oracle output.
// Set DUMP_SCHEMA_ERROR_CASES to a file to write the cases as `name<TAB>hex`.

const NODE_DW = 6;
const NODE_PW = 6;
const FIELD_DW = 3;
const FIELD_PW = 4;
const TYPE_DW = 3;
const TYPE_PW = 1;
const VALUE_DW = 2;
const VALUE_PW = 1;

type Edit = (node: StructBuilder) => void;

/** Build one Node into `node`. */
function writeNode(node: StructBuilder, id: bigint, name: string, edit: Edit): void {
  node.setU64(0, id);
  node.setText(0, name);
  node.setU16(12, SchemaNodeKind.Struct);
  edit(node);
}

function request(...nodes: readonly [bigint, string, Edit][]): Uint8Array {
  const builder = new MessageBuilder();
  const root = builder.initRoot(0, 4);
  let node = root.initList(0, nodes.length, NODE_DW, NODE_PW);
  for (let i = 0; i < nodes.length; i++) {
    if (i > 0) node = node.nextElement();
    const [id, name, edit] = nodes[i]!;
    writeNode(node, id, name, edit);
  }
  return builder.toFlat();
}

interface FieldSpec {
  name: string;
  codeOrder?: number;
  type?: number;
  offset?: number;
  ordinal?: number | null;
  disc?: number;
  valueTag?: number;
  def?: (value: StructBuilder) => void;
  typeId?: bigint;
  groupId?: bigint;
  brand?: Edit;
}

function fields(node: StructBuilder, specs: readonly FieldSpec[]): void {
  if (specs.length === 0) return;
  let field = node.initList(3, specs.length, FIELD_DW, FIELD_PW);
  for (let i = 0; i < specs.length; i++) {
    if (i > 0) field = field.nextElement();
    const spec = specs[i]!;
    field.setText(0, spec.name);
    field.setU16(0, spec.codeOrder ?? i);
    field.setU16(2, spec.disc ?? NO_DISCRIMINANT, NO_DISCRIMINANT);
    if (spec.ordinal !== null) {
      field.setU16(10, 1);
      field.setU16(12, spec.ordinal ?? i);
    }
    if (spec.groupId !== undefined) {
      field.setU16(8, 1);
      field.setU64(16, spec.groupId);
      continue;
    }
    field.setU32(4, spec.offset ?? 0);
    const tag = spec.type ?? TypeKind.UInt32;
    const type = field.initStruct(2, TYPE_DW, TYPE_PW);
    type.setU16(0, tag);
    if (spec.typeId !== undefined) type.setU64(8, spec.typeId);
    if (spec.brand) spec.brand(type.initStruct(0, 0, 1));
    const value = field.initStruct(3, VALUE_DW, VALUE_PW);
    value.setU16(0, spec.valueTag ?? tag);
    spec.def?.(value);
  }
}

function struct(dataWords: number, pointers: number, specs: readonly FieldSpec[]): Edit {
  return (node) => {
    node.setU16(14, dataWords);
    node.setU16(24, pointers);
    fields(node, specs);
  };
}

function kind(which: number, then?: Edit): Edit {
  return (node) => {
    node.setU16(12, which);
    then?.(node);
  };
}

function enumerants(names: readonly string[], codeOrders?: readonly number[]): Edit {
  return kind(SchemaNodeKind.Enum, (node) => {
    let e = node.initList(3, names.length, 1, 2);
    for (let i = 0; i < names.length; i++) {
      if (i > 0) e = e.nextElement();
      e.setText(0, names[i]!);
      e.setU16(0, codeOrders?.[i] ?? i);
    }
  });
}

interface MethodSpec {
  name: string;
  codeOrder?: number;
  param: bigint;
  result: bigint;
}

function methods(specs: readonly MethodSpec[]): Edit {
  return kind(SchemaNodeKind.Interface, (node) => {
    let m = node.initList(3, specs.length, 3, 5);
    for (let i = 0; i < specs.length; i++) {
      if (i > 0) m = m.nextElement();
      const spec = specs[i]!;
      m.setText(0, spec.name);
      m.setU16(0, spec.codeOrder ?? i);
      m.setU64(8, spec.param);
      m.setU64(16, spec.result);
    }
  });
}

/** Brand with 1 bound scope of the given bindings, written into `brand`. */
function bind(scopeId: bigint, ...bindings: (Edit | null)[]): Edit {
  return (brand) => {
    const scope = brand.initList(0, 1, 2, 1);
    scope.setU64(0, scopeId);
    let b = scope.initList(0, bindings.length, 1, 1);
    for (let i = 0; i < bindings.length; i++) {
      if (i > 0) b = b.nextElement();
      const edit = bindings[i];
      if (edit === null) continue;
      b.setU16(0, 1);
      edit!(b.initStruct(0, TYPE_DW, TYPE_PW));
    }
  };
}

function typeTag(tag: number, then?: Edit): Edit {
  return (type) => {
    type.setU16(0, tag);
    then?.(type);
  };
}

const S = 0x1000n;
const G = 0x1001n;
const E = 0x1002n;
const I = 0x1003n;
const P = 0x1004n;
const R = 0x1005n;

const u32 = (n: number) => (v: StructBuilder) => v.setU32(4, n);

interface Case {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** A generic struct bound to an enum type whose brand `brand` writes. */
function bindingCase(name: string, brand: Edit): Case {
  return {
    name,
    bytes: request(
      [P, "P", kind(SchemaNodeKind.Struct, (n) => n.setBool(288, true))],
      [E, "E", enumerants(["red"])],
      [I, "I", methods([])],
      [
        R,
        "R",
        struct(0, 1, [
          {
            name: "p",
            type: TypeKind.Struct,
            typeId: P,
            brand: bind(
              P,
              typeTag(TypeKind.Enum, (t) => {
                t.setU64(8, E);
                brand(t);
              }),
            ),
          },
        ]),
      ],
    ),
  };
}

const cases: Case[] = [
  {
    name: "generic-flag",
    bytes: request([S, "S", (n) => n.initList(5, 1, 0, 1).setText(0, "T")]),
  },
  {
    name: "group-scope",
    bytes: request(
      [S, "S", struct(1, 0, [{ name: "g", groupId: G }])],
      [G, "S.g", struct(1, 0, [])],
    ),
  },
  {
    name: "union-one-member",
    bytes: request([
      S,
      "S",
      (n) => {
        struct(1, 0, [{ name: "a", disc: 0 }])(n);
        n.setU16(30, 1);
      },
    ]),
  },
  {
    name: "union-more-than-fields",
    bytes: request([
      S,
      "S",
      (n) => {
        struct(1, 0, [{ name: "a", disc: 0 }, { name: "b", disc: 1 }])(n);
        n.setU16(30, 3);
      },
    ]),
  },
  {
    name: "union-offset",
    bytes: request([
      S,
      "S",
      (n) => {
        struct(1, 0, [{ name: "a", disc: 0 }, { name: "b", disc: 1 }])(n);
        n.setU16(30, 2);
        n.setU32(32, 7);
      },
    ]),
  },
  {
    name: "duplicate-field",
    bytes: request([S, "S", struct(1, 0, [{ name: "a" }, { name: "a", offset: 1 }])]),
  },
  {
    name: "field-code-order",
    bytes: request([S, "S", struct(1, 0, [{ name: "a", codeOrder: 5 }])]),
  },
  {
    name: "field-ordinal",
    bytes: request([
      S,
      "S",
      struct(1, 0, [{ name: "a", ordinal: 9 }, { name: "b", ordinal: 3, offset: 1 }]),
    ]),
  },
  {
    name: "field-discriminant",
    bytes: request([
      S,
      "S",
      (n) => {
        struct(1, 0, [{ name: "a", disc: 0 }, { name: "b", disc: 0 }])(n);
        n.setU16(30, 2);
        n.setU32(32, 2);
      },
    ]),
  },
  {
    name: "discriminant-count",
    bytes: request([
      S,
      "S",
      (n) => {
        struct(1, 0, [{ name: "a" }, { name: "b", offset: 1 }])(n);
        n.setU16(30, 2);
        n.setU32(32, 2);
      },
    ]),
  },
  {
    name: "field-offset",
    bytes: request([S, "S", struct(1, 0, [{ name: "a", offset: 2 }])]),
  },
  {
    name: "pointer-field-offset",
    bytes: request([S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Text, offset: 1 }])]),
  },
  {
    name: "group-reference",
    bytes: request(
      [G, "G", struct(0, 0, [])],
      [S, "S", struct(1, 0, [{ name: "g", groupId: G }])],
    ),
  },
  {
    name: "group-scope-id",
    bytes: request([S, "S", (n) => n.setBool(224, true)]),
  },
  {
    name: "enum-code-order",
    bytes: request([E, "E", enumerants(["red", "green"], [0, 0])]),
  },
  {
    name: "method-code-order",
    bytes: request(
      [P, "P", struct(0, 0, [])],
      [I, "I", methods([{ name: "m", codeOrder: 3, param: P, result: P }])],
    ),
  },
  {
    name: "value-type",
    bytes: request([S, "S", struct(1, 0, [{ name: "a", valueTag: TypeKind.Int16 }])]),
  },
  {
    name: "node-kind",
    bytes: request(
      [S, "S", struct(0, 0, [])],
      [R, "R", struct(1, 0, [{ name: "e", type: TypeKind.Enum, typeId: S }])],
    ),
  },
  {
    name: "generic-binding-int8",
    bytes: request(
      [P, "P", kind(SchemaNodeKind.Struct, (n) => n.setBool(288, true))],
      [
        R,
        "R",
        struct(0, 1, [
          { name: "p", type: TypeKind.Struct, typeId: P, brand: bind(P, typeTag(TypeKind.Int8)) },
        ]),
      ],
    ),
  },
  {
    name: "generic-binding-void",
    bytes: request(
      [P, "P", kind(SchemaNodeKind.Struct, (n) => n.setBool(288, true))],
      [
        R,
        "R",
        struct(0, 1, [
          {
            name: "p",
            type: TypeKind.Struct,
            typeId: P,
            brand: bind(P, null, typeTag(TypeKind.Void)),
          },
        ]),
      ],
    ),
  },
  bindingCase("generic-binding-enum-list", (t) =>
    bind(
      77n,
      null,
      typeTag(TypeKind.List, (l) => typeTag(TypeKind.Text)(l.initStruct(0, TYPE_DW, TYPE_PW))),
      typeTag(TypeKind.List),
    )(t.initStruct(0, 0, 1)),
  ),
  bindingCase("generic-binding-enum-any", (t) =>
    bind(
      77n,
      typeTag(TypeKind.AnyPointer, (a) => {
        a.setU16(8, 1);
        a.setU64(16, 5n);
        a.setU16(10, 2);
      }),
      typeTag(TypeKind.AnyPointer, (a) => a.setU16(10, 3)),
    )(t.initStruct(0, 0, 1)),
  ),
  bindingCase("generic-binding-enum-any-other", (t) =>
    bind(
      77n,
      typeTag(TypeKind.AnyPointer, (a) => {
        a.setU16(8, 2);
        a.setU16(10, 4);
      }),
      typeTag(TypeKind.AnyPointer, (a) => a.setU16(10, 9)),
      typeTag(TypeKind.AnyPointer, (a) => a.setU16(8, 3)),
    )(t.initStruct(0, 0, 1)),
  ),
  bindingCase("generic-binding-enum-scopes", (t) => {
    let scope = t.initStruct(0, 0, 1).initList(0, 3, 2, 1);
    scope.setU64(0, 8n);
    scope.setU16(8, 1);
    scope = scope.nextElement();
    scope.setU64(0, 9n);
    scope = scope.nextElement();
    scope.setU64(0, 10n);
    scope.setU16(8, 6);
  }),
  bindingCase("generic-binding-enum-struct", (t) =>
    bind(
      77n,
      typeTag(TypeKind.Struct, (s) => s.setU64(8, P)),
      typeTag(TypeKind.Interface, (s) => {
        s.setU64(8, I);
        s.initStruct(0, 0, 1);
      }),
      typeTag(40),
      null,
    )(t.initStruct(0, 0, 1)),
  ),
  // Reloads of the same id run the compatibility check.
  {
    name: "compat-kind",
    bytes: request([S, "S", struct(0, 0, [])], [S, "S", enumerants(["red"])]),
  },
  {
    name: "compat-discriminant-offset",
    bytes: request(
      [
        S,
        "S",
        (n) => {
          struct(1, 0, [{ name: "a", disc: 0 }, { name: "b", disc: 1 }])(n);
          n.setU16(30, 2);
          n.setU32(32, 2);
        },
      ],
      [
        S,
        "S",
        (n) => {
          struct(1, 0, [{ name: "a", disc: 0 }, { name: "b", disc: 1 }])(n);
          n.setU16(30, 2);
          n.setU32(32, 3);
        },
      ],
    ),
  },
  {
    name: "compat-group-scope",
    bytes: request(
      [S, "S", struct(1, 0, [])],
      [R, "R", struct(1, 0, [])],
      [
        G,
        "G",
        (n) => {
          n.setBool(224, true);
          n.setU64(16, S);
        },
      ],
      [
        G,
        "G",
        (n) => {
          n.setBool(224, true);
          n.setU64(16, R);
        },
      ],
    ),
  },
  {
    name: "compat-field-discriminant",
    bytes: request(
      [
        S,
        "S",
        (n) => {
          struct(1, 0, [{ name: "a", disc: 0 }, { name: "b", disc: 1 }])(n);
          n.setU16(30, 2);
          n.setU32(32, 2);
        },
      ],
      [
        S,
        "S",
        (n) => {
          struct(1, 0, [{ name: "a", disc: 1 }, { name: "b", disc: 0 }])(n);
          n.setU16(30, 2);
          n.setU32(32, 2);
        },
      ],
    ),
  },
  {
    name: "compat-field-offset",
    bytes: request(
      [S, "S", struct(1, 0, [{ name: "a", offset: 0 }])],
      [S, "S", struct(1, 0, [{ name: "a", offset: 1 }])],
    ),
  },
  {
    name: "compat-group-id",
    bytes: request(
      [S, "S", struct(1, 0, [{ name: "g", groupId: G }])],
      [S, "S", struct(1, 0, [{ name: "g", groupId: G + 7n }])],
    ),
  },
  {
    name: "compat-method-params",
    bytes: request(
      [P, "P", struct(0, 0, [])],
      [R, "R", struct(0, 0, [])],
      [I, "I", methods([{ name: "m", param: P, result: R }])],
      [I, "I", methods([{ name: "m", param: R, result: R }])],
    ),
  },
  {
    name: "compat-method-results",
    bytes: request(
      [P, "P", struct(0, 0, [])],
      [R, "R", struct(0, 0, [])],
      [I, "I", methods([{ name: "m", param: P, result: R }])],
      [I, "I", methods([{ name: "m", param: P, result: P }])],
    ),
  },
  {
    name: "compat-type-changed",
    bytes: request(
      [S, "S", struct(1, 0, [{ name: "a" }])],
      [S, "S", struct(1, 0, [{ name: "a", type: TypeKind.Int32 }])],
    ),
  },
  {
    name: "compat-enum-type",
    bytes: request(
      [E, "E", enumerants(["red"])],
      [E + 1n, "E2", enumerants(["red"])],
      [S, "S", struct(1, 0, [{ name: "a", type: TypeKind.Enum, typeId: E }])],
      [S, "S", struct(1, 0, [{ name: "a", type: TypeKind.Enum, typeId: E + 1n }])],
    ),
  },
  {
    name: "compat-struct-type",
    bytes: request(
      [P, "P", struct(0, 0, [])],
      [R, "R", struct(0, 0, [])],
      [S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Struct, typeId: P }])],
      [S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Struct, typeId: R }])],
    ),
  },
  {
    name: "compat-interface-type",
    bytes: request(
      [P, "P", methods([])],
      [R, "R", methods([])],
      [S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Interface, typeId: P }])],
      [S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Interface, typeId: R }])],
    ),
  },
  {
    name: "compat-text-to-data",
    bytes: request(
      [S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Text }])],
      [S, "S", struct(0, 1, [{ name: "a", type: TypeKind.Data }])],
    ),
  },
  {
    name: "compat-mixed-direction",
    bytes: request(
      [S, "S", struct(2, 0, [])],
      [S, "S", struct(1, 1, [])],
    ),
  },
];

const defaults: [string, number, (v: StructBuilder) => void, (v: StructBuilder) => void][] = [
  ["bool", TypeKind.Bool, (v) => v.setBool(16, false), (v) => v.setBool(16, true)],
  ["int8", TypeKind.Int8, (v) => v.setU8(2, 0xff), (v) => v.setU8(2, 5)],
  ["int16", TypeKind.Int16, (v) => v.setU16(2, 0x8000), (v) => v.setU16(2, 1)],
  ["int32", TypeKind.Int32, u32(0xffffffff), u32(7)],
  ["int64", TypeKind.Int64, (v) => v.setU64(8, 0x8000000000000000n), (v) => v.setU64(8, 3n)],
  ["uint8", TypeKind.UInt8, (v) => v.setU8(2, 0xff), (v) => v.setU8(2, 5)],
  ["uint16", TypeKind.UInt16, (v) => v.setU16(2, 0xffff), (v) => v.setU16(2, 1)],
  ["uint32", TypeKind.UInt32, u32(0xffffffff), u32(7)],
  ["uint64", TypeKind.UInt64, (v) => v.setU64(8, 0xffffffffffffffffn), (v) => v.setU64(8, 3n)],
  ["float32", TypeKind.Float32, (v) => v.setF32(4, 0.1), (v) => v.setF32(4, 1.5)],
  ["float32-big", TypeKind.Float32, (v) => v.setF32(4, 3.4028234663852886e38), (v) => v.setF32(4, -1e-7)],
  ["float32-nan", TypeKind.Float32, (v) => v.setF32(4, Number.NaN), (v) => v.setF32(4, Number.NaN)],
  ["float64", TypeKind.Float64, (v) => v.setF64(8, 0.1), (v) => v.setF64(8, 1e300)],
  ["float64-small", TypeKind.Float64, (v) => v.setF64(8, 123456.789), (v) => v.setF64(8, 1e-5)],
  ["float64-inf", TypeKind.Float64, (v) => v.setF64(8, Number.POSITIVE_INFINITY), (v) => v.setF64(8, -0)],
  ["float64-int", TypeKind.Float64, (v) => v.setF64(8, 100), (v) => v.setF64(8, 1e15)],
  ["float64-1e16", TypeKind.Float64, (v) => v.setF64(8, 1e16), (v) => v.setF64(8, 2 ** 60)],
];
for (const [name, tag, a, b] of defaults) {
  cases.push({
    name: `compat-default-${name}`,
    bytes: request(
      [S, "S", struct(1, 0, [{ name: "a", type: tag, def: a }])],
      [S, "S", struct(1, 0, [{ name: "a", type: tag, def: b }])],
    ),
  });
}
cases.push({
  name: "compat-default-enum",
  bytes: request(
    [E, "E", enumerants(["red", "green", "blue"])],
    [S, "S", struct(1, 0, [{ name: "a", type: TypeKind.Enum, typeId: E, def: (v) => v.setU16(2, 2) }])],
    [S, "S", struct(1, 0, [{ name: "a", type: TypeKind.Enum, typeId: E }])],
  ),
});

/** Cap'n Proto 1.6.1 results for the cases above. */
const CPP: Readonly<Record<string, string>> = {
  "generic-flag":
    "expected node.getIsGeneric(); if parameter list is non-empty, isGeneric must be true",
  "group-scope":
    "expected loader.isGroupScopeConsistent(node); group node does not belong to the struct that references it",
  "union-one-member":
    "expected structNode.getDiscriminantCount() != 1 [1 != 1]; union must have at least two members",
  "union-more-than-fields":
    "expected structNode.getDiscriminantCount() <= fields.size() [3 <= 2]; struct can't have more union fields than total fields",
  "union-offset":
    "expected (static_cast<uint64_t>(structNode.getDiscriminantOffset()) + 1) * 16 <= dataSizeInBits [128 <= 64]; union discriminant is out-of-bounds",
  "duplicate-field":
    "duplicate name; name = a",
  "field-code-order":
    "expected field.getCodeOrder() < sawCodeOrder.size() && !sawCodeOrder[field.getCodeOrder()]; invalid codeOrder",
  "field-ordinal":
    "expected ordinal.getExplicit() >= nextOrdinal [3 >= 10]; fields were not ordered by ordinal",
  "field-discriminant":
    "expected field.getDiscriminantValue() < sawDiscriminantValue.size() && !sawDiscriminantValue[field.getDiscriminantValue()]; invalid discriminantValue",
  "discriminant-count":
    "expected nonDiscriminantPos < fields.size() [2 < 2]; discriminantCount did not match fields",
  "field-offset":
    "expected fieldBits * (offset + 1) <= dataSizeInBits && fieldIsPointer * (offset + 1) <= pointerCount; field offset out-of-bounds; offset = 2; dataSizeInBits = 64; pointerCount = 0",
  "pointer-field-offset":
    "expected fieldBits * (offset + 1) <= dataSizeInBits && fieldIsPointer * (offset + 1) <= pointerCount; field offset out-of-bounds; offset = 1; dataSizeInBits = 0; pointerCount = 1",
  "group-reference":
    "expected loader.isGroupReferenceValid(groupId, nodeId); group field's type is not a group scoped to this struct; groupId = 4097",
  "group-scope-id":
    "expected scopeId != 0 [0 != 0]; group node missing scopeId",
  "enum-code-order":
    "expected enumerant.getCodeOrder() < enumerants.size() && !sawCodeOrder[enumerant.getCodeOrder()]; invalid codeOrder; enumerant.getName() = green",
  "method-code-order":
    "expected method.getCodeOrder() < methods.size() && !sawCodeOrder[method.getCodeOrder()]; invalid codeOrder",
  "value-type":
    "expected value.which() == expectedValueType [3 == 8]; Value did not match type.; (uint)value.which() = 3; (uint)expectedValueType = 8",
  "node-kind":
    "expected node.which() == expectedKind [1 == 2]; expected a different kind of node for this ID; id = 4096; (uint)expectedKind = 2; (uint)node.which() = 1; node.getDisplayName() = S",
  "generic-binding-int8":
    "expected isPointer; generic type parameter must be a pointer type; type = (int8 = void)",
  "generic-binding-void":
    "expected isPointer; generic type parameter must be a pointer type; type = (void = void)",
  "generic-binding-enum-list":
    "expected isPointer; generic type parameter must be a pointer type; type = (enum = (typeId = 4098, brand = (scopes = [(scopeId = 77, bind = [(unbound = void), (type = (list = (elementType = (text = void)))), (type = (list = ()))])])))",
  "generic-binding-enum-any":
    "expected isPointer; generic type parameter must be a pointer type; type = (enum = (typeId = 4098, brand = (scopes = [(scopeId = 77, bind = [(type = (anyPointer = (parameter = (scopeId = 5, parameterIndex = 2)))), (type = (anyPointer = (unconstrained = (capability = void))))])])))",
  "generic-binding-enum-any-other":
    "expected isPointer; generic type parameter must be a pointer type; type = (enum = (typeId = 4098, brand = (scopes = [(scopeId = 77, bind = [(type = (anyPointer = (implicitMethodParameter = (parameterIndex = 4)))), (type = (anyPointer = (unconstrained = ()))), (type = (anyPointer = ()))])])))",
  "generic-binding-enum-scopes":
    "expected isPointer; generic type parameter must be a pointer type; type = (enum = (typeId = 4098, brand = (scopes = [(scopeId = 8, inherit = void), (scopeId = 9), (scopeId = 10)])))",
  "generic-binding-enum-struct":
    "expected isPointer; generic type parameter must be a pointer type; type = (enum = (typeId = 4098, brand = (scopes = [(scopeId = 77, bind = [(type = (struct = (typeId = 4100))), (type = (interface = (typeId = 4099, brand = ()))), (type = ()), (unbound = void)])])))",
  "compat-kind":
    "expected node.which() == replacement.which() [1 == 2]; kind of declaration changed",
  "compat-discriminant-offset":
    "expected replacement.getDiscriminantOffset() == structNode.getDiscriminantOffset() [3 == 2]; union discriminant position changed",
  "compat-group-scope":
    "expected replacementScopeId == scopeId [4101 == 4096]; group node's scope changed",
  "compat-field-discriminant":
    "expected discriminant == replacementDiscriminant [0 == 1]; Field discriminant changed.",
  "compat-field-offset":
    "expected slot.getOffset() == replacementSlot.getOffset() [0 == 1]; field position changed",
  "compat-group-id":
    "expected field.getGroup().getTypeId() == replacement.getGroup().getTypeId() [4097 == 4104]; group id changed",
  "compat-method-params":
    "expected method.getParamStructType() == replacement.getParamStructType() [4100 == 4101]; Updated method has different parameters.",
  "compat-method-results":
    "expected method.getResultStructType() == replacement.getResultStructType() [4101 == 4100]; Updated method has different results.",
  "compat-type-changed":
    "a type was changed",
  "compat-enum-type":
    "expected replacement.getEnum().getTypeId() == type.getEnum().getTypeId() [4099 == 4098]; type changed enum type",
  "compat-struct-type":
    "expected replacement.getStruct().getTypeId() == type.getStruct().getTypeId() [4101 == 4100]; type changed to incompatible struct type",
  "compat-interface-type":
    "expected replacement.getInterface().getTypeId() == type.getInterface().getTypeId() [4101 == 4100]; type changed to incompatible interface type",
  "compat-text-to-data":
    "expected value.which() == replacement.which() [12 == 13]",
  "compat-mixed-direction":
    "Schema node contains some changes that are upgrades and some that are downgrades.  All changes must be in the same direction for compatibility.",
  "compat-default-bool":
    "expected value.getBool() == replacement.getBool() [false == true]; default value changed",
  "compat-default-int8":
    "expected value.getInt8() == replacement.getInt8() [-1 == 5]; default value changed",
  "compat-default-int16":
    "expected value.getInt16() == replacement.getInt16() [-32768 == 1]; default value changed",
  "compat-default-int32":
    "expected value.getInt32() == replacement.getInt32() [-1 == 7]; default value changed",
  "compat-default-int64":
    "expected value.getInt64() == replacement.getInt64() [-9223372036854775808 == 3]; default value changed",
  "compat-default-uint8":
    "expected value.getUint8() == replacement.getUint8() [255 == 5]; default value changed",
  "compat-default-uint16":
    "expected value.getUint16() == replacement.getUint16() [65535 == 1]; default value changed",
  "compat-default-uint32":
    "expected value.getUint32() == replacement.getUint32() [4294967295 == 7]; default value changed",
  "compat-default-uint64":
    "expected value.getUint64() == replacement.getUint64() [18446744073709551615 == 3]; default value changed",
  "compat-default-float32":
    "expected value.getFloat32() == replacement.getFloat32() [0.1 == 1.5]; default value changed",
  "compat-default-float32-big":
    "expected value.getFloat32() == replacement.getFloat32() [3.4028235e38 == -1e-07]; default value changed",
  "compat-default-float32-nan":
    "expected value.getFloat32() == replacement.getFloat32() [nan == nan]; default value changed",
  "compat-default-float64":
    "expected value.getFloat64() == replacement.getFloat64() [0.1 == 1e300]; default value changed",
  "compat-default-float64-small":
    "expected value.getFloat64() == replacement.getFloat64() [123456.789 == 1e-05]; default value changed",
  "compat-default-float64-inf":
    "expected value.getFloat64() == replacement.getFloat64() [inf == -0]; default value changed",
  "compat-default-float64-int":
    "expected value.getFloat64() == replacement.getFloat64() [100 == 1e15]; default value changed",
  "compat-default-float64-1e16":
    "expected value.getFloat64() == replacement.getFloat64() [1e16 == 1.152921504606847e18]; default value changed",
  "compat-default-enum":
    "expected value.getEnum() == replacement.getEnum() [2 == 0]; default value changed",
};

const dump = process.env.DUMP_SCHEMA_ERROR_CASES;
if (dump) {
  writeFileSync(
    dump,
    cases.map((c) => `${c.name}\t${Buffer.from(c.bytes).toString("hex")}\n`).join(""),
  );
}

function loadAll(bytes: Uint8Array): string {
  const nodes = Message.fromFlat(bytes).root().getP(0);
  const loader = new SchemaLoader();
  try {
    for (let i = 0; i < nodes.listLen(); i++) loader.loadNode(nodes.listGetP(i));
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    return (err as CapnpError).message;
  }
  return `ok n=${nodes.listLen()}`;
}

describe("SchemaLoader.loadNode rejects with the C++ SchemaLoader description", () => {
  for (const c of cases) {
    test(c.name, () => {
      expect(loadAll(c.bytes)).toBe(CPP[c.name]!);
    });
  }
});

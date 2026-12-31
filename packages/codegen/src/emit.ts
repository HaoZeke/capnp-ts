/**
 * TypeScript emitter for CodeGeneratorRequest ASTs (capnpc-ts v1).
 *
 * Emits one ESM module per requested schema file:
 *   - struct dataWordCount / pointerCount layout constants
 *   - typed field getters (Ptr methods) with schema-default XOR args
 *   - enums as const maps (no TypeScript `enum` keyword)
 *   - union which() + arm tag constants
 *   - UInt64/Int64 always via getU64 (bigint), never getU32
 *   - Float32 via getF32 (IEEE bit XOR); Float64 via getF64
 *
 * Scalar defaults come from Field.slot.defaultValue (zero when omitted in schema).
 */

import type {
  AppliedAnnotation,
  BrandAst,
  CgrAst,
  FieldAst,
  MethodAst,
  NodeAst,
  TypeAst,
  ValueAst,
} from "./cgr-walk.ts";
import { NO_DISCRIMINANT, formatType } from "./cgr-walk.ts";
import { basename, dirname, join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

export type EmitResult = {
  /** Paths written (absolute or cwd-relative as given to writeFileSync). */
  written: string[];
  /** Generated source when no file path was resolved (stdout fallback). */
  stdoutFallback?: string;
};

/** Map schema path `foo/bar.capnp` -> `bar.ts` (cwd of the plugin process). */
export function outputNameForSchema(schemaPath: string): string {
  const base = basename(schemaPath);
  const stem = base.endsWith(".capnp") ? base.slice(0, -".capnp".length) : base;
  return `${stem}.ts`;
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

/** Short type name from Node.displayName (`path:Person.PhoneNumber` -> `Person_PhoneNumber`). */
export function shortTypeName(displayName: string): string {
  const colon = displayName.lastIndexOf(":");
  const nested = colon >= 0 ? displayName.slice(colon + 1) : displayName;
  const bare = nested.includes("/")
    ? nested.slice(nested.lastIndexOf("/") + 1)
    : nested;
  // Cap'n nested dots are not valid TS identifiers; use underscores.
  return bare.replace(/\./g, "_").replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * File stem from `dir/other.capnp:Slot`. capnpc-c++ puts that file in its
 * own namespace so the name cannot collide with a type in this file.
 */
function schemaFileStem(displayName: string): string {
  const colon = displayName.lastIndexOf(":");
  const path = colon >= 0 ? displayName.slice(0, colon) : displayName;
  const base = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
  const stem = base.endsWith(".capnp") ? base.slice(0, -".capnp".length) : base;
  let safe = stem.replace(/[^A-Za-z0-9_]/g, "_");
  if (!safe || /^[0-9]/.test(safe)) safe = `_${safe}`;
  return safe || "external";
}

/** Safe identifier for a field / enumerant name (already schema identifiers). */
function ident(name: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Words that a strict mode module cannot bind as a name. A Cap'n Proto const
 * can have one of these names, and is exported with "_" appended, as
 * capnpc-c++ appends "_" to a name that is a C++ keyword. A Cap'n Proto name
 * cannot contain "_", so the result does not collide with another name.
 */
const RESERVED_BINDINGS = new Set([
  "arguments", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "enum", "eval", "export",
  "extends", "false", "finally", "for", "function", "if", "implements", "import",
  "in", "instanceof", "interface", "let", "new", "null", "package", "private",
  "protected", "public", "return", "static", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);

/** `name`, or `name_` when a module cannot declare `name`. */
function bindingName(name: string): string {
  return RESERVED_BINDINGS.has(name) ? `${name}_` : name;
}

/** Upper-snake layout constant prefix from short type name. */
function upperSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/_+/g, "_")
    .toUpperCase();
}

// ---------------------------------------------------------------------------
// Type / offset helpers
// ---------------------------------------------------------------------------

/** Cap'n slot offset → data-section byte offset (or bit for bool). */
function dataByteOffset(typeWhich: string, slotOffset: number): number {
  switch (typeWhich) {
    case "bool":
      return slotOffset; // bit index; caller uses getBool
    case "int8":
    case "uint8":
      return slotOffset;
    case "int16":
    case "uint16":
    case "enum":
      return slotOffset * 2;
    case "int32":
    case "uint32":
    case "float32":
      return slotOffset * 4;
    case "int64":
    case "uint64":
    case "float64":
      return slotOffset * 8;
    default:
      return slotOffset;
  }
}

/** JS literal for a number (finite / NaN / ±Infinity / -0). */
function jsNumberLiteral(n: number): string {
  if (Number.isNaN(n)) return globalValue("NaN");
  if (n === Infinity) return globalValue("Infinity");
  if (n === -Infinity) return `-${globalValue("Infinity")}`;
  if (Object.is(n, -0)) return "-0";
  return String(n);
}

/**
 * Schema default as a TypeScript default-parameter expression, or null when
 * the zero language default is enough (omit the `= …` only when value is the
 * type's zero; still fine to emit `= 0` — callers pass through to get*).
 */
function scalarDefaultExpr(
  typeWhich: string,
  dv: ValueAst | undefined,
): string {
  if (!dv) {
    if (typeWhich === "bool") return "false";
    if (typeWhich === "int64" || typeWhich === "uint64") return "0n";
    return "0";
  }
  switch (typeWhich) {
    case "bool":
      if (dv.which === "bool") return dv.value ? "true" : "false";
      return "false";
    case "int8":
    case "int16":
    case "int32":
      if (
        dv.which === "int8" ||
        dv.which === "int16" ||
        dv.which === "int32"
      ) {
        return jsNumberLiteral(dv.value);
      }
      return "0";
    case "uint8":
    case "uint16":
    case "uint32":
    case "enum":
      if (
        dv.which === "uint8" ||
        dv.which === "uint16" ||
        dv.which === "uint32" ||
        dv.which === "enum"
      ) {
        return jsNumberLiteral(dv.value >>> 0);
      }
      // Signed Value tags used for unsigned slots (defensive).
      if (
        dv.which === "int8" ||
        dv.which === "int16" ||
        dv.which === "int32"
      ) {
        return jsNumberLiteral(dv.value >>> 0);
      }
      return "0";
    case "int64":
      if (dv.which === "int64" || dv.which === "uint64") {
        return `${dv.value}n`;
      }
      return "0n";
    case "uint64":
      if (dv.which === "uint64" || dv.which === "int64") {
        // Emit as unsigned bigint literal (mask to 64 bits).
        const u = BigInt.asUintN(64, dv.value);
        return `${u}n`;
      }
      return "0n";
    case "float32":
    case "float64":
      if (dv.which === "float32" || dv.which === "float64") {
        // Generated C++ for Cap'n Proto 1.6.1 passes a mask to getDataField
        // and setDataField only when the float default compares unequal to
        // zero. -0.0 compares equal to zero, so the mask is 0 and the raw
        // bits stay on the wire.
        if (dv.value === 0) return "0";
        return jsNumberLiteral(dv.value);
      }
      return "0";
    default:
      return "0";
  }
}

// ---------------------------------------------------------------------------
// Node selection for a requested file
// ---------------------------------------------------------------------------

/** All node ids nested under a file id (scopeId chain). */
export function nodesForFile(ast: CgrAst, fileId: bigint): NodeAst[] {
  const ids = new Set<bigint>([fileId]);
  // Auto-generated Method$Params and Method$Results nodes have scopeId 0.
  // They still belong to the file named in displayName.
  const file = ast.nodes.find((n) => n.id === fileId);
  const prefix = file?.displayName ? `${file.displayName}:` : "";
  if (prefix) {
    for (const n of ast.nodes) {
      if (
        n.scopeId === 0n &&
        n.which !== "file" &&
        n.displayName.startsWith(prefix)
      ) {
        ids.add(n.id);
      }
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of ast.nodes) {
      if (ids.has(n.scopeId) && !ids.has(n.id)) {
        ids.add(n.id);
        grew = true;
      }
    }
  }
  return ast.nodes.filter((n) => ids.has(n.id) && n.which !== "file");
}

type ModuleEmitContext = {
  byId: Map<bigint, NodeAst>;
  names: AddedNames;
  ownerFileByNodeId: Map<bigint, bigint>;
  currentFileId: bigint;
  importAliases: Map<bigint, string>;
  /** Disambiguated stub name for a type whose file was not requested. */
  externalAliasNames: Map<bigint, string>;
};

/**
 * Names of the accessors that earlier capnpc-ts releases did not generate: `hasX`,
 * `disownX`, `adoptX`, `initX` of a list that is not a struct list,
 * `getXBuilder`, `getXBuilderAt`, `getXBytes`, `getXAtBytes`, `getXLen` and
 * `getXAt` of a primitive, enum, Void, Data or AnyPointer list, and the
 * `_BYTES` and `_SHAPE` constants. A schema can already give one of these names to an
 * older accessor or to a nested node, so each one is a placeholder until the
 * module is complete. Then it takes its name, or that name with "_" appended
 * until no other declaration in the module has it, in the order of the module
 * text. capnpc-c++ appends "_" in the same way to a name that is a C++ keyword.
 */
class AddedNames {
  private readonly bases: string[] = [];

  name(base: string): string {
    this.bases.push(base);
    return `\u0000${this.bases.length - 1}\u0000`;
  }

  resolve(source: string): string {
    const declared = declaredNames(source);
    const resolved: string[] = [];
    return source.replace(/\u0000(\d+)\u0000/g, (_, i: string) => {
      const k = Number(i);
      let name = resolved[k];
      if (name === undefined) {
        name = this.bases[k]!;
        while (declared.has(name)) name = `${name}_`;
        declared.add(name);
        resolved[k] = name;
      }
      return name;
    });
  }
}

/** Names declared at the top level of a generated module. */
function declaredNames(source: string): Set<string> {
  const declared = new Set<string>();
  const declaration =
    /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:const|let|var|function|type|interface|class|enum)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of source.matchAll(declaration)) declared.add(m[1]!);
  return declared;
}

/**
 * The globals that generated code names, with the type of each value. A
 * top-level enum, union struct or const declares its name in the module, and a
 * type parameter declares its name for types, so a schema can hide any of
 * them. The emitter writes each use with `globalValue` or `globalType`, and
 * `resolveGlobals` then writes the global's own name, or `__capnp_<name>` with
 * an alias when the module declares that name. A Cap'n Proto name cannot
 * contain "_", so no schema declares the alias.
 */
const GLOBALS = {
  Array: "globalThis.ArrayConstructor",
  BigInt: "globalThis.BigIntConstructor",
  Error: "globalThis.ErrorConstructor",
  Infinity: "number",
  NaN: "number",
  Object: "globalThis.ObjectConstructor",
  Uint8Array: "globalThis.Uint8ArrayConstructor",
  undefined: "undefined",
} as const;

type GlobalName = keyof typeof GLOBALS;

function globalValue(name: GlobalName): string {
  return `\u0001v${name}\u0001`;
}

function globalType(name: "Uint8Array"): string {
  return `\u0001t${name}\u0001`;
}

/**
 * Runtime exports that generated code names, with the name each has in the
 * runtime package. A top-level enum or union struct declares its name in the
 * module, and a type parameter declares its name for types, so a schema can
 * hide one of them. The emitter writes each use with `runtimeName` and each
 * import specifier with `runtimeImport`. `resolveGlobals` then writes the
 * usual name, or imports the export as `__capnp_<name>` when the module
 * declares that name. Types are checked against type parameters as well.
 */
const RUNTIME_NAMES = {
  Ptr: { from: "Ptr", type: true },
  StructBuilder: { from: "StructBuilder", type: true },
  PtrKind: { from: "PtrKind", type: false },
  CapnpMessage: { from: "Message", type: false },
} as const;

type RuntimeName = keyof typeof RUNTIME_NAMES;

function runtimeName(name: RuntimeName): string {
  return `\u0001r${name}\u0001`;
}

function runtimeImport(name: RuntimeName): string {
  return `\u0001i${name}\u0001`;
}

const PTR = runtimeName("Ptr");
const STRUCT_BUILDER = runtimeName("StructBuilder");
const PTR_KIND = runtimeName("PtrKind");
const CAPNP_MESSAGE = runtimeName("CapnpMessage");

/**
 * Types that a generated module declares for AnyPointer and brand parameters.
 * A top-level enum, union struct or const, or a type parameter, can have one
 * of these names. The emitter writes each with `H`, and `resolveGlobals` then
 * writes the name, or `__capnp_<name>` when the module declares that name.
 */
const HELPER_TYPES = [
  "CapnpAnyPointer",
  "CapnpAnyStruct",
  "CapnpAnyList",
  "CapnpCapability",
  "CapnpBranded",
  "CapnpText",
  "CapnpData",
  "CapnpList",
] as const;

const H = Object.fromEntries(HELPER_TYPES.map((name) => [name, `\u0001h${name}\u0001`])) as Record<
  (typeof HELPER_TYPES)[number],
  string
>;

/** Line of the module where `resolveGlobals` puts the aliases. */
const GLOBAL_ALIASES = "\u0001aliases\u0001";

function resolveGlobals(source: string): string {
  const declared = declaredNames(source);
  const typeParams = new Set<string>(declared);
  for (const m of source.matchAll(/([A-Za-z_$][\w$]*) extends \u0001hCapnpAnyPointer\u0001/g)) {
    typeParams.add(m[1]!);
  }
  source = source.replace(/\u0001h(\w+)\u0001/g, (_, name: string) =>
    typeParams.has(name) ? `__capnp_${name}` : name,
  );
  const hidden = (name: RuntimeName): boolean =>
    RUNTIME_NAMES[name].type ? typeParams.has(name) : declared.has(name);
  source = source.replace(/\u0001([ri])(\w+)\u0001/g, (_, kind: string, raw: string) => {
    const name = raw as RuntimeName;
    const from = RUNTIME_NAMES[name].from;
    const local = hidden(name) ? `__capnp_${from}` : name;
    if (kind === "r") return local;
    return local === from ? from : `${from} as ${local}`;
  });
  const values = new Set<GlobalName>();
  const types = new Set<GlobalName>();
  const body = source.replace(/\u0001([vt])(\w+)\u0001/g, (_, kind: string, raw: string) => {
    const name = raw as GlobalName;
    if (kind === "v" ? !declared.has(name) : !typeParams.has(name)) return name;
    (kind === "v" ? values : types).add(name);
    return `__capnp_${name}`;
  });
  const aliases: string[] = [];
  for (const name of Object.keys(GLOBALS) as GlobalName[]) {
    if (values.has(name)) {
      // A const named globalThis hides it as a value but not as a namespace
      // in types. Indirect eval runs in the global scope, and strict code
      // cannot declare the name eval.
      aliases.push(
        declared.has("globalThis")
          ? `const __capnp_${name}: ${GLOBALS[name]} = (0, eval)("this").${name};`
          : `const __capnp_${name} = globalThis.${name};`,
      );
    }
    if (types.has(name)) aliases.push(`type __capnp_${name} = globalThis.${name};`);
  }
  return body.replace(
    `${GLOBAL_ALIASES}\n`,
    aliases.length === 0 ? "" : `\n${aliases.join("\n")}\n`,
  );
}

/**
 * `T_Ptr` or `T_Builder` of struct `n`. A nested enum or a nested struct with
 * a union declares the type `T_Ptr` or `T_Builder` itself, so then the alias
 * is `T_Ptr_` or `T_Builder_`. Cap'n Proto names have no "_", so no nested
 * node takes that name.
 */
function structAliasName(
  n: NodeAst,
  suffix: "Ptr" | "Builder",
  byId: Map<bigint, NodeAst>,
): string {
  const base = `${shortTypeName(n.displayName)}_${suffix}`;
  const declared = n.nestedNodes.some((c) => {
    if (c.name !== suffix) return false;
    const child = byId.get(c.id);
    return child?.which === "enum" || (child?.struct?.discriminantCount ?? 0) > 0;
  });
  return declared ? `${base}_` : base;
}

function buildOwnerFileMap(ast: CgrAst, byId: Map<bigint, NodeAst>): Map<bigint, bigint> {
  const memo = new Map<bigint, bigint>();
  const resolve = (id: bigint): bigint => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const n = byId.get(id);
    if (!n) return 0n;
    if (n.which === "file") {
      memo.set(id, n.id);
      return n.id;
    }
    const owner = resolve(n.scopeId);
    memo.set(id, owner);
    return owner;
  };
  for (const n of ast.nodes) resolve(n.id);
  return memo;
}

/** The `ElemSize` a list of `elem` is read as. */
function listElementSize(elem: TypeAst): number {
  switch (elem.which) {
    case "void":
      return 0;
    case "bool":
      return 1;
    case "int8":
    case "uint8":
      return 2;
    case "int16":
    case "uint16":
    case "enum":
      return 3;
    case "int32":
    case "uint32":
    case "float32":
      return 4;
    case "int64":
    case "uint64":
    case "float64":
      return 5;
    case "struct":
      return 7;
    default:
      return 6;
  }
}

function collectReferencedTypeIds(t: TypeAst, out: Set<bigint>): void {
  if (t.which === "list") {
    collectReferencedTypeIds(t.elementType, out);
    return;
  }
  if (t.which === "struct" || t.which === "interface" || t.which === "enum") {
    out.add(t.typeId);
    if (t.brand) {
      for (const scope of t.brand.scopes) {
        for (const b of scope.bind ?? []) {
          if (b) collectReferencedTypeIds(b, out);
        }
      }
    }
  }
}

function collectNodeTypeRefs(
  node: NodeAst,
  out: Set<bigint>,
  byId: Map<bigint, NodeAst>,
): void {
  if (node.struct) {
    for (const f of node.struct.fields) {
      if (f.slot) collectReferencedTypeIds(f.slot.type, out);
    }
  }
  if (node.const) {
    collectReferencedTypeIds(node.const.type, out);
  }
  for (const m of node.methods ?? []) {
    out.add(m.paramStructType);
    out.add(m.resultStructType);
    for (const brand of [m.paramBrand, m.resultBrand]) {
      for (const scope of brand?.scopes ?? []) {
        for (const b of scope.bind ?? []) {
          if (b) collectReferencedTypeIds(b, out);
        }
      }
    }
  }
  const seen = new Set<bigint>();
  const walk = (id: bigint): void => {
    if (seen.has(id)) return;
    seen.add(id);
    out.add(id);
    const n = byId.get(id);
    if (!n) return;
    for (const m of n.methods ?? []) {
      out.add(m.paramStructType);
      out.add(m.resultStructType);
    }
    for (const s of n.superclasses ?? []) walk(s.id);
  };
  for (const s of node.superclasses ?? []) walk(s.id);
}

function typeMentionsBrand(t: TypeAst): boolean {
  if (t.which === "list") return typeMentionsBrand(t.elementType);
  if (t.which === "struct" || t.which === "interface" || t.which === "enum") {
    return !!t.brand && t.brand.scopes.length > 0;
  }
  return false;
}

function nodeMentionsBrand(node: NodeAst): boolean {
  const types: TypeAst[] = [];
  for (const f of node.struct?.fields ?? []) {
    if (f.slot) types.push(f.slot.type);
  }
  if (node.const) types.push(node.const.type);
  return types.some(typeMentionsBrand);
}

function paramNames(node: NodeAst | undefined): string[] {
  return (node?.parameters ?? []).map((p, i) => ident(p) || `T${i}`);
}

/** `<T extends CapnpAnyPointer = CapnpAnyPointer, ...>` or empty. */
function ownerGenericClause(owner: NodeAst, extra?: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (clause: string): void => {
    const name = clause.split(/\s/)[0] ?? clause;
    if (seen.has(name)) return;
    seen.add(name);
    parts.push(clause);
  };
  for (const name of paramNames(owner)) {
    add(`${name} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`);
  }
  if (extra) add(extra);
  return parts.length === 0 ? "" : `<${parts.join(", ")}>`;
}

function ownerPtrReceiver(owner: NodeAst, ctx: ModuleEmitContext): string {
  const names = paramNames(owner);
  if (names.length === 0) return `ptr: ${PTR}`;
  return `ptr: ${structAliasName(owner, "Ptr", ctx.byId)}<${names.join(", ")}>`;
}

function implicitMethodParamName(
  index: number,
  method?: MethodAst,
): string {
  const direct = method?.implicitParameters?.[index];
  if (direct !== undefined) return ident(direct) || `M${index}`;
  return `M${index}`;
}

/** TypeScript type of one brand binding. Pointer types stay in the Capnp* family. */
function tsBrandArg(
  t: TypeAst,
  ctx: ModuleEmitContext,
  owner: NodeAst,
  method?: MethodAst,
): string {
  switch (t.which) {
    case "text":
      return H.CapnpText;
    case "data":
      return H.CapnpData;
    case "list":
      return `${H.CapnpList}<${tsBrandArg(t.elementType, ctx, owner, method)}>`;
    case "struct":
      return ptrTypeForStruct(t.typeId, ctx, t.brand, owner, method);
    case "interface":
      return ptrTypeForInterface(t.typeId, ctx, t.brand, owner, method);
    case "anyPointer":
      if (t.constraint.which === "parameter") {
        const scopeNode = ctx.byId.get(t.constraint.scopeId);
        const raw =
          scopeNode?.parameters?.[t.constraint.parameterIndex] ??
          `T${t.constraint.parameterIndex}`;
        return ident(raw) || `T${t.constraint.parameterIndex}`;
      }
      if (t.constraint.which === "implicitMethodParameter") {
        return implicitMethodParamName(t.constraint.parameterIndex, method);
      }
      switch (t.constraint.anyKind) {
        case "struct":
          return H.CapnpAnyStruct;
        case "list":
          return H.CapnpAnyList;
        case "capability":
          return H.CapnpCapability;
        default:
          return H.CapnpAnyPointer;
      }
    default:
      return H.CapnpAnyPointer;
  }
}

function brandArgList(
  typeId: bigint,
  brand: BrandAst | undefined,
  ctx: ModuleEmitContext,
  owner: NodeAst,
  method?: MethodAst,
): string {
  const n = ctx.byId.get(typeId);
  const params = n?.parameters;
  if (!params || params.length === 0 || !brand) return "";
  const scope = brand.scopes.find((s) => s.scopeId === typeId);
  if (!scope) return "";
  if (scope.which === "inherit") {
    const names = paramNames(n);
    const inScope = new Set(paramNames(owner));
    if (names.length > 0 && names.every((name) => inScope.has(name))) {
      return `<${names.join(", ")}>`;
    }
    return `<${names.map(() => H.CapnpAnyPointer).join(", ")}>`;
  }
  const binds = scope.bind ?? [];
  const args = params.map((_, i) => {
    const b = binds[i];
    return b ? tsBrandArg(b, ctx, owner, method) : H.CapnpAnyPointer;
  });
  return `<${args.join(", ")}>`;
}

function ptrTypeForStruct(
  typeId: bigint,
  ctx: ModuleEmitContext,
  brand?: BrandAst,
  owner?: NodeAst,
  method?: MethodAst,
): string {
  const n = ctx.byId.get(typeId);
  if (!n) return PTR;
  const args = owner ? brandArgList(typeId, brand, ctx, owner, method) : "";
  const external = ctx.externalAliasNames.get(typeId);
  if (external) return external + args;
  const base = structAliasName(n, "Ptr", ctx.byId);
  const fileId = ctx.ownerFileByNodeId.get(typeId) ?? ctx.currentFileId;
  if (fileId === ctx.currentFileId) return base + args;
  const alias = ctx.importAliases.get(fileId);
  return (alias ? `${alias}.${base}` : base) + args;
}

/** Builder type of a struct, or `StructBuilder` for a type with no generated alias here. */
function builderTypeForStruct(
  typeId: bigint,
  ctx: ModuleEmitContext,
  brand?: BrandAst,
  owner?: NodeAst,
): string {
  const n = ctx.byId.get(typeId);
  if (!n || ctx.externalAliasNames.has(typeId)) return STRUCT_BUILDER;
  const args = owner ? brandArgList(typeId, brand, ctx, owner) : "";
  const base = structAliasName(n, "Builder", ctx.byId);
  const fileId = ctx.ownerFileByNodeId.get(typeId) ?? ctx.currentFileId;
  if (fileId === ctx.currentFileId) return base + args;
  const alias = ctx.importAliases.get(fileId);
  return (alias ? `${alias}.${base}` : base) + args;
}

function ptrTypeForInterface(
  typeId: bigint,
  ctx: ModuleEmitContext,
  brand?: BrandAst,
  owner?: NodeAst,
  method?: MethodAst,
): string {
  const n = ctx.byId.get(typeId);
  if (!n) return PTR;
  const args = owner ? brandArgList(typeId, brand, ctx, owner, method) : "";
  const external = ctx.externalAliasNames.get(typeId);
  if (external) return external + args;
  const base = `${shortTypeName(n.displayName)}_Capability`;
  const fileId = ctx.ownerFileByNodeId.get(typeId) ?? ctx.currentFileId;
  if (fileId === ctx.currentFileId) return base + args;
  const alias = ctx.importAliases.get(fileId);
  return (alias ? `${alias}.${base}` : base) + args;
}

/**
 * Parameter names a generated struct should carry. The node itself wins.
 * Otherwise inherit them from the method brand or implicit parameters that
 * name this struct as its params or results type.
 */
function scopeParamNames(node: NodeAst, ctx: ModuleEmitContext): string[] {
  const out: string[] = [];
  const seen = new Set<bigint>();
  let scope = node.scopeId;
  while (scope !== 0n && !seen.has(scope)) {
    seen.add(scope);
    const parent = ctx.byId.get(scope);
    if (!parent) break;
    for (const name of paramNames(parent)) {
      if (name && !out.includes(name)) out.push(name);
    }
    scope = parent.scopeId;
  }
  return out;
}

function effectiveParamNames(node: NodeAst, ctx: ModuleEmitContext): string[] {
  const own = paramNames(node);
  const names: string[] = [];
  const add = (name: string): void => {
    if (name && !names.includes(name)) names.push(name);
  };
  // Enclosing scopes and the interface that generated this struct come
  // before the struct's own parameters (often a method's implicit ones).
  for (const name of scopeParamNames(node, ctx)) add(name);
  const implicit: string[] = [];
  for (const other of ctx.byId.values()) {
    for (const m of other.methods ?? []) {
      const isParam = m.paramStructType === node.id;
      const isResult = m.resultStructType === node.id;
      if (!isParam && !isResult) continue;
      for (const name of paramNames(other)) add(name);
      const brand = isParam ? m.paramBrand : m.resultBrand;
      for (const scope of brand?.scopes ?? []) {
        if (scope.which !== "inherit") continue;
        for (const name of paramNames(ctx.byId.get(scope.scopeId))) add(name);
      }
      for (const raw of m.implicitParameters ?? []) {
        const name = ident(raw) || raw;
        if (name && !implicit.includes(name)) implicit.push(name);
      }
    }
  }
  for (const name of own) add(name);
  for (const name of implicit) add(name);
  return names;
}

function nodeWithParams(node: NodeAst, names: string[]): NodeAst {
  const current = paramNames(node);
  if (
    current.length === names.length &&
    current.every((name, i) => name === names[i])
  ) {
    return node;
  }
  return { ...node, parameters: names };
}

function methodTypeParamClause(
  m: MethodAst,
  iface: NodeAst,
  ctx: ModuleEmitContext,
): string {
  const names: string[] = [];
  const add = (name: string): void => {
    if (name && !names.includes(name)) names.push(name);
  };
  for (const id of [m.paramStructType, m.resultStructType]) {
    const n = ctx.byId.get(id);
    if (n) for (const name of effectiveParamNames(n, ctx)) add(name);
  }
  for (const name of paramNames(iface)) add(name);
  for (const raw of m.implicitParameters ?? []) add(ident(raw) || raw);
  if (names.length === 0) return "";
  return `<${names
    .map((name) => `${name} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`)
    .join(", ")}>`;
}

function structAliasType(
  id: bigint,
  brand: BrandAst | undefined,
  ctx: ModuleEmitContext,
  owner: NodeAst,
  method?: MethodAst,
): string {
  const n = ctx.byId.get(id);
  if (!n || n.which !== "struct") return PTR;
  const rendered = ptrTypeForStruct(id, ctx, brand, owner, method);
  if (rendered.includes("<")) return rendered;
  const names = effectiveParamNames(n, ctx);
  if (names.length === 0) return rendered;
  return `${rendered}<${names.join(", ")}>`;
}

function brandLiteral(brand: BrandAst | undefined): string {
  if (!brand || brand.scopes.length === 0) return "[]";
  const scopes = brand.scopes
    .map((scope) => {
      if (scope.which === "inherit") {
        return `{ scopeId: 0x${scope.scopeId.toString(16)}n, which: "inherit" }`;
      }
      const bind = (scope.bind ?? [])
        .map((b) => (b ? JSON.stringify(formatType(b)) : "null"))
        .join(", ");
      return (
        `{ scopeId: 0x${scope.scopeId.toString(16)}n, which: "bind", ` +
        `bind: [${bind}] }`
      );
    })
    .join(", ");
  return `[${scopes}]`;
}

function anyPointerTsType(
  t: TypeAst & { which: "anyPointer" },
  owner: NodeAst,
  byId: Map<bigint, NodeAst>,
): { typeName: string; genericParam?: string } {
  if (t.constraint.which === "parameter") {
    const scopeNode = byId.get(t.constraint.scopeId);
    const rawName =
      scopeNode?.parameters?.[t.constraint.parameterIndex] ??
      `T${t.constraint.parameterIndex}`;
    const paramName = ident(rawName) || `T${t.constraint.parameterIndex}`;
    return {
      typeName: paramName,
      genericParam: `${paramName} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`,
    };
  }
  if (t.constraint.which === "implicitMethodParameter") {
    const paramName = `M${t.constraint.parameterIndex}`;
    return {
      typeName: paramName,
      genericParam: `${paramName} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`,
    };
  }
  switch (t.constraint.anyKind) {
    case "struct":
      return { typeName: H.CapnpAnyStruct };
    case "list":
      return { typeName: H.CapnpAnyList };
    case "capability":
      return { typeName: H.CapnpCapability };
    default:
      return { typeName: H.CapnpAnyPointer };
  }
}

// ---------------------------------------------------------------------------
// Emit one module
// ---------------------------------------------------------------------------

function emitEnum(node: NodeAst, lines: string[]): void {
  const name = shortTypeName(node.displayName);
  const enumerants = node.enumerants ?? [];
  lines.push(`/** Enum ${node.displayName} (const map; no TS enum keyword). */`);
  lines.push(`export const ${name} = {`);
  for (let i = 0; i < enumerants.length; i++) {
    const e = enumerants[i]!;
    lines.push(`  ${ident(e.name)}: ${i},`);
  }
  lines.push(`} as const;`);
  lines.push(
    `export type ${name} = (typeof ${name})[keyof typeof ${name}];`,
  );
  lines.push(``);
  emitApplied(upperSnake(name), node.appliedAnnotations, lines);
  for (const e of enumerants) {
    emitApplied(`${upperSnake(name)}_${upperSnake(ident(e.name))}`, e.appliedAnnotations, lines);
  }
}

function isPointerValue(v: ValueAst): boolean {
  return (
    v.which === "list" ||
    v.which === "struct" ||
    v.which === "interface" ||
    v.which === "anyPointer"
  );
}

function fieldPointerDefaultBytes(field: FieldAst): number[] | undefined {
  const slot = field.slot;
  if (!slot || !slot.hadExplicitDefault) return undefined;
  const dv = slot.defaultValue;
  if (!dv) return undefined;
  if (
    dv.which === "list" ||
    dv.which === "struct" ||
    dv.which === "interface" ||
    dv.which === "anyPointer"
  ) {
    return dv.pointerBytes && dv.pointerBytes.length > 0 ? dv.pointerBytes : undefined;
  }
  return undefined;
}

/** `as const` is rejected on these expressions (TS1355). */
function constAssertion(expr: string): string {
  if (
    expr === globalValue("undefined") ||
    expr === globalValue("NaN") ||
    expr === globalValue("Infinity") ||
    expr === `-${globalValue("Infinity")}`
  ) {
    return "";
  }
  return " as const";
}

function annotationValueLiteral(v: ValueAst): string | undefined {
  switch (v.which) {
    case "void":
      return undefined;
    case "bool":
      return v.value ? "true" : "false";
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32":
    case "float32":
    case "float64":
      return jsNumberLiteral(v.value);
    case "int64":
    case "uint64":
      return `${v.value}n`;
    case "text":
      return JSON.stringify(v.value);
    case "data":
      return `new ${globalValue("Uint8Array")}([${Array.from(v.value).join(", ")}])`;
    case "enum":
      return String(v.value);
    case "list":
    case "struct":
    case "interface":
    case "anyPointer": {
      const bytes = v.pointerBytes;
      if (!bytes || bytes.length === 0) return undefined;
      return `new ${globalValue("Uint8Array")}([${bytes.join(", ")}])`;
    }
    default:
      return undefined;
  }
}

function emitApplied(
  name: string,
  applied: AppliedAnnotation[] | undefined,
  lines: string[],
): void {
  if (!applied || applied.length === 0) return;
  const body = applied
    .map((a) => {
      const id = `0x${a.id.toString(16)}n`;
      const value = annotationValueLiteral(a.value);
      return value === undefined ? `{ id: ${id} }` : `{ id: ${id}, value: ${value} }`;
    })
    .join(", ");
  lines.push(`export const ${name}_APPLIED_ANNOTATIONS = [${body}] as const;`, ``);
}

function emitConst(node: NodeAst, names: AddedNames, lines: string[]): void {
  const c = node.const;
  if (!c) return;
  const stem = ident(shortTypeName(node.displayName));
  const name = bindingName(stem);
  const v = c.value;
  lines.push(
    `/** Const ${node.displayName}: ${formatType(c.type)}. */`,
  );
  switch (v.which) {
    case "void": {
      const expr = globalValue("undefined");
      lines.push(`export const ${name} = ${expr}${constAssertion(expr)};`, ``);
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    case "bool": {
      const expr = v.value ? "true" : "false";
      lines.push(`export const ${name} = ${expr}${constAssertion(expr)};`, ``);
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32":
    case "enum": {
      const expr = jsNumberLiteral(v.value);
      lines.push(`export const ${name} = ${expr}${constAssertion(expr)};`, ``);
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    case "int64":
    case "uint64": {
      const expr = `${v.value}n`;
      lines.push(`export const ${name} = ${expr}${constAssertion(expr)};`, ``);
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    case "float32":
    case "float64": {
      const expr = jsNumberLiteral(v.value);
      lines.push(`export const ${name} = ${expr}${constAssertion(expr)};`, ``);
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    case "text": {
      const expr = JSON.stringify(v.value);
      lines.push(
        `export const ${name} = ${expr}${constAssertion(expr)};`,
        `/** Bytes of ${name} as the schema gives them, without the NUL. ${name} decodes them as UTF-8. */`,
        `export const ${names.name(`${upperSnake(stem)}_BYTES`)} = ${bytesLiteral(textValueBytes(v))};`,
        ``,
      );
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    case "data":
      lines.push(
        `export const ${name} = new ${globalValue("Uint8Array")}([${Array.from(v.value).join(", ")}]);`,
        ``,
      );
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    case "list":
    case "struct":
    case "interface":
    case "anyPointer": {
      if (!v.pointerBytes || v.pointerBytes.length === 0) {
        lines.push(`export const ${name} = null as const;`, ``);
        emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
        return;
      }
      const base = upperSnake(stem);
      lines.push(
        `const ${base}_BYTES = new ${globalValue("Uint8Array")}([${v.pointerBytes.join(", ")}]);`,
        `const ${base}_PTR = ${CAPNP_MESSAGE}.fromFlat(${base}_BYTES).root();`,
        `export const ${name}: ${PTR} = ${base}_PTR;`,
        ``,
      );
      emitApplied(upperSnake(stem), node.appliedAnnotations, lines);
      return;
    }
    default:
      return;
  }
}

function emitAnnotation(node: NodeAst, lines: string[]): void {
  const a = node.annotation;
  if (!a) return;
  const base = upperSnake(ident(shortTypeName(node.displayName)));
  lines.push(
    `/** Annotation ${node.displayName}. */`,
    `export const ${base}_ANNOTATION_ID = 0x${node.id.toString(16)}n;`,
    `export const ${base}_ANNOTATION_TARGETS_MASK = ${a.targetsMask};`,
    `export const ${base}_ANNOTATION_TYPE = ${JSON.stringify(formatType(a.type))} as const;`,
    ``,
  );
  emitApplied(base, node.appliedAnnotations, lines);
}

function emitFieldGetter(
  owner: NodeAst,
  typeName: string,
  field: FieldAst,
  ctx: ModuleEmitContext,
  lines: string[],
): void {
  if (!field.slot) return;
  const fname = ident(field.name);
  const fn = `${typeName}_get${fname[0]!.toUpperCase()}${fname.slice(1)}`;
  const t = field.slot.type;
  const off = field.slot.offset;
  const dv = field.slot.defaultValue;
  const dfltExpr = scalarDefaultExpr(t.which, dv);
  const byteOff = dataByteOffset(t.which, off);
  const ptrDefaultBytes = fieldPointerDefaultBytes(field);
  const typeFmt = formatType(t);
  if (
    typeFmt.includes("brand{") ||
    typeFmt.startsWith("AnyPointer(parameter") ||
    typeFmt.startsWith("AnyPointer(implicitMethodParameter")
  ) {
    lines.push(
      `export const ${upperSnake(typeName)}_${upperSnake(fname)}_TYPE = ${JSON.stringify(typeFmt)} as const;`,
      ``,
    );
  }

  let generic = ownerGenericClause(owner);
  const recv = ownerPtrReceiver(owner, ctx);

  switch (t.which) {
    case "void":
      // No payload; union arms use which() only.
      return;
    case "bool":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): boolean {`,
        `  return ptr.getBool(${off}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "int8":
      // Signed: XOR bits via getU8, then sign-extend to int8.
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return (ptr.getU8(${byteOff}, dflt & 0xff) << 24) >> 24;`,
        `}`,
        ``,
      );
      return;
    case "uint8":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return ptr.getU8(${byteOff}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "int16":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return (ptr.getU16(${byteOff}, dflt & 0xffff) << 16) >> 16;`,
        `}`,
        ``,
      );
      return;
    case "uint16":
    case "enum":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return ptr.getU16(${byteOff}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "int32":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return ptr.getU32(${byteOff}, dflt | 0) | 0;`,
        `}`,
        ``,
      );
      return;
    case "uint32":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return ptr.getU32(${byteOff}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "int64":
      // CRITICAL: full u64 path (bigint). Never getU32 for 64-bit fields.
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt: bigint = ${dfltExpr}): bigint {`,
        `  return ${globalValue("BigInt")}.asIntN(64, ptr.getU64(${byteOff}, dflt));`,
        `}`,
        ``,
      );
      return;
    case "uint64":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt: bigint = ${dfltExpr}): bigint {`,
        `  return ptr.getU64(${byteOff}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "float32":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return ptr.getF32(${byteOff}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "float64":
      lines.push(
        `export function ${fn}${generic}(${recv}, dflt = ${dfltExpr}): number {`,
        `  return ptr.getF64(${byteOff}, dflt);`,
        `}`,
        ``,
      );
      return;
    case "text":
      if (field.slot.hadExplicitDefault && dv?.which === "text") {
        const dflt = `${upperSnake(typeName)}_${upperSnake(fname)}_DEFAULT`;
        const dfltBytes = ctx.names.name(`${dflt}_BYTES`);
        lines.push(
          `const ${dflt} = ${JSON.stringify(dv.value)};`,
          `const ${dfltBytes} = ${bytesLiteral(textValueBytes(dv))};`,
          `export function ${fn}${generic}(${recv}): string {`,
          `  return ptr.getText(${off}, ${dflt});`,
          `}`,
          ``,
          `/** The bytes of the field without the NUL and not decoded, as C++ \`Text::Reader\` holds them. */`,
          `export function ${ctx.names.name(`${fn}Bytes`)}${generic}(${recv}): ${globalType("Uint8Array")} {`,
          `  return ptr.getTextBytes(${off}, ${dfltBytes});`,
          `}`,
          ``,
        );
      } else {
        lines.push(
          `export function ${fn}${generic}(${recv}): string {`,
          `  return ptr.getText(${off});`,
          `}`,
          ``,
          `/** The bytes of the field without the NUL and not decoded, as C++ \`Text::Reader\` holds them. */`,
          `export function ${ctx.names.name(`${fn}Bytes`)}${generic}(${recv}): ${globalType("Uint8Array")} {`,
          `  return ptr.getTextBytes(${off});`,
          `}`,
          ``,
        );
      }
      return;
    case "data":
      if (field.slot.hadExplicitDefault && dv?.which === "data") {
        const dflt = `${upperSnake(typeName)}_${upperSnake(fname)}_DEFAULT`;
        lines.push(
          `const ${dflt} = new ${globalValue("Uint8Array")}([${Array.from(dv.value).join(", ")}]);`,
          `export function ${fn}${generic}(${recv}): ${globalType("Uint8Array")} {`,
          `  return ptr.getData(${off}, ${dflt});`,
          `}`,
          ``,
        );
      } else {
        lines.push(
          `export function ${fn}${generic}(${recv}): ${globalType("Uint8Array")} {`,
          `  return ptr.getData(${off});`,
          `}`,
          ``,
        );
      }
      return;
    case "list":
    case "struct":
    case "interface":
    case "anyPointer": {
      let retType = PTR;
      if (t.which === "struct") {
        retType = ptrTypeForStruct(t.typeId, ctx, t.brand, owner);
      } else if (t.which === "interface") {
        retType = ptrTypeForInterface(t.typeId, ctx, t.brand, owner);
      } else if (t.which === "anyPointer") {
        const anyTy = anyPointerTsType(t, owner, ctx.byId);
        retType = anyTy.typeName;
        generic = ownerGenericClause(owner, anyTy.genericParam);
      }
      const kindArg = t.which === "struct" ? `, "struct"` : "";
      const readField = (fallback: string | null): string => {
        if (t.which === "struct") {
          return fallback === null
            ? `ptr.readStructPointer(${off})`
            : `ptr.readStructPointer(${off}, ${fallback})`;
        }
        if (t.which === "list") {
          const size = listElementSize(t.elementType);
          return `ptr.readListPointer(${off}, ${fallback ?? "null"}, ${size})`;
        }
        if (t.which === "anyPointer") return `ptr.getAnyPointer(${off})`;
        return `ptr.getP(${off}${kindArg})`;
      };
      if (ptrDefaultBytes && ptrDefaultBytes.length > 0) {
        const dflt = `${upperSnake(typeName)}_${upperSnake(fname)}_DEFAULT`;
        const nested = t.which === "struct" || t.which === "list";
        const body = nested
          ? `  return ${readField(`${dflt}_PTR`)} as ${retType};`
          : `  const p = ${readField(null)};\n  return (p.kind === ${PTR_KIND}.Null ? ${dflt}_PTR : p) as ${retType};`;
        lines.push(
          `const ${dflt}_BYTES = new ${globalValue("Uint8Array")}([${ptrDefaultBytes.join(", ")}]);`,
          `const ${dflt}_PTR = ${CAPNP_MESSAGE}.fromFlat(${dflt}_BYTES).root();`,
          `export function ${fn}${generic}(${recv}): ${retType} {`,
          body,
          `}`,
          ``,
        );
      } else {
        lines.push(
          `export function ${fn}${generic}(${recv}): ${retType} {`,
          `  return ${readField(null)} as ${retType};`,
          `}`,
          ``,
        );
      }
      if (isCapabilityType(t)) {
        lines.push(
          `export function ${ctx.names.name(`${fn}Reader`)}${ownerGenericClause(owner)}(${recv}): __capnp_CapabilityReader {`,
          `  return __capnp_readCapability(ptr, ${off});`,
          `}`,
          ``,
        );
      } else if (t.which === "anyPointer") {
        lines.push(
          `export function ${ctx.names.name(`${fn}Reader`)}${ownerGenericClause(owner)}(${recv}): __capnp_AnyPointerReader {`,
          `  return new __capnp_AnyPointerReader(ptr, ${off});`,
          `}`,
          ``,
        );
      }
      if (t.which === "list") {
        // Element access helpers for List(Struct|Text|Data).
        const elem = t.elementType;
        if (
          elem.which === "struct" ||
          elem.which === "list" ||
          elem.which === "interface"
        ) {
          const elemType =
            elem.which === "struct"
              ? ptrTypeForStruct(elem.typeId, ctx, elem.brand, owner)
              : elem.which === "interface"
                ? ptrTypeForInterface(elem.typeId, ctx, elem.brand, owner)
                : PTR;
          // Struct elements are a struct entry. List and interface elements are
          // the pointer itself, including pointer 0 of a composite element.
          const read =
            elem.which === "struct"
              ? `listGetStruct(index) as ${elemType}`
              : `listGetPointerElement(index) as ${elemType}`;
          lines.push(
            `export function ${fn}Len${generic}(${recv}): number {`,
            `  return ${fn}(ptr).listLen();`,
            `}`,
            ``,
            `export function ${fn}At${generic}(${recv}, index: number): ${elemType} {`,
            `  return ${fn}(ptr).${read};`,
            `}`,
            ``,
          );
        } else if (elem.which === "text") {
          // listGetText handles List(Text) pointer elements and composite
          // downgrade (list evolution); never listGetP(i).getText(0).
          lines.push(
            `export function ${fn}Len${generic}(${recv}): number {`,
            `  return ${fn}(ptr).listLen();`,
            `}`,
            ``,
            `export function ${fn}At${generic}(${recv}, index: number): string {`,
            `  return ${fn}(ptr).listGetText(index);`,
            `}`,
            ``,
            `export function ${ctx.names.name(`${fn}AtBytes`)}${generic}(${recv}, index: number): ${globalType("Uint8Array")} {`,
            `  return ${fn}(ptr).listGetTextBytes(index);`,
            `}`,
            ``,
          );
        } else {
          const at = listElementRead(elem.which);
          if (at) {
            lines.push(
              `export function ${ctx.names.name(`${fn}Len`)}${generic}(${recv}): number {`,
              `  return ${fn}(ptr).listLen();`,
              `}`,
              ``,
              `export function ${ctx.names.name(`${fn}At`)}${generic}(${recv}, ${at.index ?? "index"}: number): ${at.type} {`,
              at.body.includes("list.") ? `  const list = ${fn}(ptr);` : `  ${fn}(ptr);`,
              `  ${at.body}`,
              `}`,
              ``,
            );
          }
        }
        emitListReaders(fn, elem, owner, generic, recv, ctx, lines);
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Type and element function of the `ListReader` of a list of `elem`, like
 * C++ `List<T>::Reader`. A nested list element is a `ListReader` of its own,
 * opened with its element size. With `bytes`, a Text element is its bytes.
 */
function typedElement(
  elem: TypeAst,
  owner: NodeAst,
  ctx: ModuleEmitContext,
  bytes: boolean,
): { type: string; fn: string } | undefined {
  switch (elem.which) {
    case "text":
      return bytes
        ? { type: globalType("Uint8Array"), fn: "(list, index) => list.listGetTextBytes(index)" }
        : { type: "string", fn: "(list, index) => list.listGetText(index)" };
    case "struct": {
      const type = ptrTypeForStruct(elem.typeId, ctx, elem.brand, owner);
      return { type, fn: `(list, index) => list.listGetStruct(index) as ${type}` };
    }
    case "interface":
      return { type: "__capnp_CapabilityReader", fn: "__capnp_readCapability" };
    case "anyPointer":
      if (isCapabilityType(elem)) {
        return { type: "__capnp_CapabilityReader", fn: "__capnp_readCapability" };
      }
      return {
        type: "__capnp_AnyPointerReader",
        fn: "(list, index) => new __capnp_AnyPointerReader(list, index)",
      };
    case "list": {
      const inner = typedElement(elem.elementType, owner, ctx, bytes);
      if (!inner) return undefined;
      const size = listElementSize(elem.elementType);
      return {
        type: `__capnp_ListReader<${inner.type}>`,
        fn: `(list, index) => new __capnp_ListReader(list.listGetPointerElement(index, "list", ${size}), ${inner.fn})`,
      };
    }
    default: {
      const at = listElementRead(elem.which);
      if (!at) return undefined;
      const body = at.body.startsWith("return ") && !at.body.includes("\n")
        ? at.body.slice("return ".length, -1)
        : `{\n    ${at.body.replace(/\n  /g, "\n    ")}\n  }`;
      const params = at.index === undefined ? "list, index" : `_list, ${at.index}`;
      return { type: at.type, fn: `(${params}) => ${body}` };
    }
  }
}

/** An interface, or an AnyPointer constrained to a capability (`Capability`). */
function isCapabilityType(t: TypeAst): boolean {
  return (
    t.which === "interface" ||
    (t.which === "anyPointer" &&
      t.constraint.which === "unconstrained" &&
      t.constraint.anyKind === "capability")
  );
}

function listLeaf(t: TypeAst): TypeAst {
  return t.which === "list" ? listLeaf(t.elementType) : t;
}

/**
 * The `Reader` getter of a list field, which opens the list once and returns
 * a `ListReader`, and the `AtReader` getter of a list of lists, capabilities
 * or AnyPointer, which returns one typed element. Lists of Text, and lists
 * of lists of Text, also get `BytesReader` and `AtBytesReader` forms.
 */
function emitListReaders(
  fn: string,
  elem: TypeAst,
  owner: NodeAst,
  generic: string,
  recv: string,
  ctx: ModuleEmitContext,
  lines: string[],
): void {
  const typedAt = elem.which === "list" || elem.which === "interface" || elem.which === "anyPointer";
  const forms: Array<[string, boolean]> = [["", false]];
  if (listLeaf(elem).which === "text") forms.push(["Bytes", true]);
  for (const [suffix, bytes] of forms) {
    const reader = typedElement(elem, owner, ctx, bytes);
    if (!reader) continue;
    const readerFn = ctx.names.name(`${fn}${suffix}Reader`);
    lines.push(
      `export function ${readerFn}${generic}(${recv}): __capnp_ListReader<${reader.type}> {`,
      `  return new __capnp_ListReader(${fn}(ptr), ${reader.fn});`,
      `}`,
      ``,
    );
    if (typedAt) {
      lines.push(
        `export function ${ctx.names.name(`${fn}At${suffix}Reader`)}${generic}(${recv}, index: number): ${reader.type} {`,
        `  return ${readerFn}(ptr).get(index);`,
        `}`,
        ``,
      );
    }
  }
}

/** The bytes of a Text value without the NUL. */
function textValueBytes(v: { value: string; bytes?: Uint8Array }): Uint8Array {
  return v.bytes ?? new TextEncoder().encode(v.value);
}

function bytesLiteral(bytes: Uint8Array): string {
  return `new ${globalValue("Uint8Array")}([${Array.from(bytes).join(", ")}])`;
}

/** `ListShape` literal for list elements of type `elem`. */
function listShapeLiteral(elem: TypeAst, ctx: ModuleEmitContext): string {
  switch (elem.which) {
    case "void":
      return "{ esize: __capnp_ElemSize.Void }";
    case "bool":
      return "{ esize: __capnp_ElemSize.Bit }";
    case "int8":
    case "uint8":
      return "{ esize: __capnp_ElemSize.Byte }";
    case "int16":
    case "uint16":
    case "enum":
      return "{ esize: __capnp_ElemSize.TwoBytes }";
    case "int32":
    case "uint32":
    case "float32":
      return "{ esize: __capnp_ElemSize.FourBytes }";
    case "int64":
    case "uint64":
    case "float64":
      return "{ esize: __capnp_ElemSize.EightBytes }";
    case "struct": {
      const s = ctx.byId.get(elem.typeId)?.struct;
      return `{ esize: __capnp_ElemSize.Composite, dwords: ${s?.dataWordCount ?? 0}, pwords: ${s?.pointerCount ?? 0} }`;
    }
    case "list":
      return `{ esize: __capnp_ElemSize.Pointer, element: ${listShapeLiteral(elem.elementType, ctx)} }`;
    default:
      return "{ esize: __capnp_ElemSize.Pointer }";
  }
}

/**
 * Return type and body of the generated `At` reader of a list of `which`,
 * like C++ `List<T>::Reader::operator[]`. The body reads `list`, which the
 * field getter opened with the element size. A Data element is a copy.
 */
function listElementRead(
  which: TypeAst["which"],
): { type: string; body: string; index?: string } | undefined {
  const get = (expr: string, type = "number") => ({ type, body: `return ${expr};` });
  switch (which) {
    case "void":
      return { type: "undefined", body: `return ${globalValue("undefined")};`, index: "_index" };
    case "bool":
      return get("list.listGetBool(index)", "boolean");
    case "int8":
      return get("(list.listGetU8(index) << 24) >> 24");
    case "uint8":
      return get("list.listGetU8(index)");
    case "int16":
      return get("(list.listGetU16(index) << 16) >> 16");
    case "uint16":
    case "enum":
      return get("list.listGetU16(index)");
    case "int32":
      return get("list.listGetU32(index) | 0");
    case "uint32":
      return get("list.listGetU32(index)");
    case "float32":
      return get("list.listGetF32(index)");
    case "int64":
      return get(`${globalValue("BigInt")}.asIntN(64, list.listGetU64(index))`, "bigint");
    case "uint64":
      return get("list.listGetU64(index)", "bigint");
    case "float64":
      return get("list.listGetF64(index)");
    case "data":
      return {
        type: globalType("Uint8Array"),
        body: [
          `const elem = list.listGetPointerElement(index, "data");`,
          `  if (elem.isNull) return new ${globalValue("Uint8Array")}(0);`,
          `  const out = new ${globalValue("Uint8Array")}(elem.listLen());`,
          `  elem.listCopyU8(out);`,
          `  return out;`,
        ].join("\n"),
      };
    case "anyPointer":
      return get(`list.listGetPointerElement(index, "any")`, PTR);
    default:
      return undefined;
  }
}

/**
 * Element type and `ListBuilder` write for the array form of a list setter,
 * as C++ `setX(kj::ArrayPtr<const T>)`. C++ has no such form for lists of
 * structs, capabilities or AnyPointer.
 */
function listItems(
  elem: TypeAst,
): { type: string; write?: (value: string) => string } | undefined {
  const call = (method: string) => (value: string) => `list.${method}(i, ${value});`;
  switch (elem.which) {
    case "void":
      return { type: "undefined" };
    case "bool":
      return { type: "boolean", write: call("setBool") };
    case "int8":
      return { type: "number", write: call("setI8") };
    case "uint8":
      return { type: "number", write: call("setU8") };
    case "int16":
      return { type: "number", write: call("setI16") };
    case "uint16":
    case "enum":
      return { type: "number", write: call("setU16") };
    case "int32":
      return { type: "number", write: call("setI32") };
    case "uint32":
      return { type: "number", write: call("setU32") };
    case "float32":
      return { type: "number", write: call("setF32") };
    case "int64":
      return { type: "bigint", write: call("setI64") };
    case "uint64":
      return { type: "bigint", write: call("setU64") };
    case "float64":
      return { type: "number", write: call("setF64") };
    case "text":
      return {
        type: `(string | ${globalType("Uint8Array")})`,
        write: (value) => {
          return `{\n    const v = ${value};\n    if (typeof v === "string") list.setText(i, v);\n    else list.setTextBytes(i, v);\n  }`;
        },
      };
    case "data":
      return { type: globalType("Uint8Array"), write: call("setData") };
    case "list":
      return { type: PTR, write: call("setPointer") };
    default:
      return undefined;
  }
}

function emitFieldSetter(
  owner: NodeAst,
  typeName: string,
  field: FieldAst,
  discriminantByte: number | undefined,
  ctx: ModuleEmitContext,
  lines: string[],
): void {
  if (!field.slot) return;
  const fname = ident(field.name);
  const fn = `${typeName}_set${fname[0]!.toUpperCase()}${fname.slice(1)}`;
  const t = field.slot.type;
  const off = field.slot.offset;
  const dfltExpr = scalarDefaultExpr(t.which, field.slot.defaultValue);
  const byteOff = dataByteOffset(t.which, off);
  const initFn = `${typeName}_init${fname[0]!.toUpperCase()}${fname.slice(1)}`;
  const select =
    discriminantByte !== undefined && field.discriminant !== NO_DISCRIMINANT
      ? [`  ptr.setU16(${discriminantByte}, ${field.discriminant});`]
      : [];

  const emit = (signature: string, write: string | undefined): void => {
    lines.push(`export function ${fn}(${signature}): void {`, ...select);
    if (write) lines.push(`  ${write}`);
    lines.push(`}`, ``);
  };

  /** `hasX`, `disownX` and `adoptX` of a pointer field, as C++ generates them. */
  const ownership = (): void => {
    const stem = `${fname[0]!.toUpperCase()}${fname.slice(1)}`;
    const unionCheck =
      discriminantByte !== undefined && field.discriminant !== NO_DISCRIMINANT
        ? [`  if (ptr.getU16(${discriminantByte}) !== ${field.discriminant}) return false;`]
        : [];
    lines.push(
      `export function ${ctx.names.name(`${typeName}_has${stem}`)}(ptr: ${PTR} | ${STRUCT_BUILDER}): boolean {`,
      ...unionCheck,
      `  return !ptr.isNullP(${off});`,
      `}`,
      ``,
      `export function ${ctx.names.name(`${typeName}_disown${stem}`)}(ptr: ${STRUCT_BUILDER}): __capnp_Orphan {`,
      `  return ptr.disown(${off});`,
      `}`,
      ``,
      `export function ${ctx.names.name(`${typeName}_adopt${stem}`)}(ptr: ${STRUCT_BUILDER}, value: __capnp_Orphan): void {`,
      ...select,
      `  ptr.adopt(${off}, value);`,
      `}`,
      ``,
    );
  };

  switch (t.which) {
    case "void":
      if (select.length > 0) emit(`ptr: ${STRUCT_BUILDER}`, undefined);
      return;
    case "bool":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: boolean, dflt = ${dfltExpr}`,
        `ptr.setBool(${off}, value, dflt);`,
      );
      return;
    case "int8":
    case "uint8":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: number, dflt = ${dfltExpr}`,
        `ptr.setU8(${byteOff}, value, dflt);`,
      );
      return;
    case "int16":
    case "uint16":
    case "enum":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: number, dflt = ${dfltExpr}`,
        `ptr.setU16(${byteOff}, value, dflt);`,
      );
      return;
    case "int32":
    case "uint32":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: number, dflt = ${dfltExpr}`,
        `ptr.setU32(${byteOff}, value, dflt);`,
      );
      return;
    case "int64":
    case "uint64":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: bigint, dflt: bigint = ${dfltExpr}`,
        `ptr.setU64(${byteOff}, value, dflt);`,
      );
      return;
    case "float32":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: number, dflt = ${dfltExpr}`,
        `ptr.setF32(${byteOff}, value, dflt);`,
      );
      return;
    case "float64":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: number, dflt = ${dfltExpr}`,
        `ptr.setF64(${byteOff}, value, dflt);`,
      );
      return;
    case "text":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: string | ${globalType("Uint8Array")}`,
        `if (typeof value === "string") ptr.setText(${off}, value);\n  else ptr.setTextBytes(${off}, value);`,
      );
      ownership();
      return;
    case "data":
      emit(
        `ptr: ${STRUCT_BUILDER}, value: ${globalType("Uint8Array")}`,
        `ptr.setData(${off}, value);`,
      );
      ownership();
      return;
    case "struct": {
      const valueType = ptrTypeForStruct(t.typeId, ctx, t.brand, owner);
      const g = ownerGenericClause(owner);
      lines.push(
        `export function ${fn}${g}(ptr: ${STRUCT_BUILDER}, value: ${valueType}): void {`,
        ...select,
        `  ptr.setP(${off}, value);`,
        `}`,
        ``,
      );
      const target = ctx.byId.get(t.typeId)?.struct;
      if (target) {
        lines.push(
          `export function ${initFn}(ptr: ${STRUCT_BUILDER}): ${STRUCT_BUILDER} {`,
          ...select,
          `  return ptr.initStruct(${off}, ${target.dataWordCount}, ${target.pointerCount});`,
          `}`,
          ``,
        );
      }
      ownership();
      return;
    }
    case "list": {
      const shape = ctx.names.name(`${upperSnake(typeName)}_${upperSnake(fname)}_SHAPE`);
      lines.push(`const ${shape} = ${listShapeLiteral(t.elementType, ctx)} as const;`, ``);
      const elem = t.elementType;
      const items = listItems(elem);
      if (items) {
        const fill = items.write
          ? [`  for (let i = 0; i < items.length; i++) ${items.write("items[i]!")}`]
          : [];
        lines.push(
          `export function ${fn}(ptr: ${STRUCT_BUILDER}, value: ${PTR} | readonly ${items.type}[]): void {`,
          ...select,
          `  if (!${globalValue("Array")}.isArray(value)) {`,
          `    ptr.setP(${off}, value as ${PTR});`,
          `    return;`,
          `  }`,
          `  const items = value as readonly ${items.type}[];`,
          items.write
            ? `  const list = __capnp_ListBuilder.init(ptr, ${off}, ${shape}, items.length);`
            : `  __capnp_ListBuilder.init(ptr, ${off}, ${shape}, items.length);`,
          ...fill,
          `}`,
          ``,
        );
      } else {
        emit(`ptr: ${STRUCT_BUILDER}, value: ${PTR}`, `ptr.setP(${off}, value);`);
      }
      const target =
        elem.which === "struct" ? ctx.byId.get(elem.typeId)?.struct : undefined;
      if (target) {
        lines.push(
          `export function ${initFn}(ptr: ${STRUCT_BUILDER}, count: number): ${STRUCT_BUILDER} {`,
          ...select,
          `  return ptr.initList(${off}, count, ${target.dataWordCount}, ${target.pointerCount});`,
          `}`,
          ``,
        );
      } else if (elem.which !== "struct") {
        lines.push(
          `export function ${ctx.names.name(initFn)}(ptr: ${STRUCT_BUILDER}, count: number): __capnp_ListBuilder {`,
          ...select,
          `  return __capnp_ListBuilder.init(ptr, ${off}, ${shape}, count);`,
          `}`,
          ``,
        );
      }
      const stem = `${fname[0]!.toUpperCase()}${fname.slice(1)}`;
      const dflt = fieldPointerDefaultBytes(field)
        ? `, ${upperSnake(typeName)}_${upperSnake(fname)}_DEFAULT_PTR`
        : "";
      const builderFn = ctx.names.name(`${typeName}_get${stem}Builder`);
      lines.push(
        `export function ${builderFn}(ptr: ${STRUCT_BUILDER}): __capnp_ListBuilder {`,
        `  return __capnp_ListBuilder.open(ptr, ${off}, ${shape}${dflt});`,
        `}`,
        ``,
      );
      if (target && elem.which === "struct") {
        const builderType = builderTypeForStruct(elem.typeId, ctx, elem.brand, owner);
        lines.push(
          `/** Element \`index\` of the list as a struct builder, like C++ \`get${stem}()[index]\`. */`,
          `export function ${ctx.names.name(`${typeName}_get${stem}BuilderAt`)}${ownerGenericClause(owner)}(ptr: ${STRUCT_BUILDER}, index: number): ${builderType} {`,
          `  return ${builderFn}(ptr).getStruct(index) as ${builderType};`,
          `}`,
          ``,
        );
      }
      ownership();
      return;
    }
    case "interface": {
      const valueType = ptrTypeForInterface(t.typeId, ctx, t.brand, owner);
      const g = ownerGenericClause(owner);
      lines.push(
        `export function ${fn}${g}(ptr: ${STRUCT_BUILDER}, value: ${valueType}): void {`,
        ...select,
        `  ptr.setP(${off}, value);`,
        `}`,
        ``,
      );
      ownership();
      return;
    }
    case "anyPointer": {
      const anyTy = anyPointerTsType(t, owner, ctx.byId);
      const generic = ownerGenericClause(owner, anyTy.genericParam);
      lines.push(
        `export function ${fn}${generic}(ptr: ${STRUCT_BUILDER}, value: ${anyTy.typeName}): void {`,
        ...select,
        `  ptr.setP(${off}, value);`,
        `}`,
        ``,
      );
      ownership();
      return;
    }
    default:
      return;
  }
}


/**
 * Typed stubs for an interface.
 *
 * A client wraps an imported capability so a call reads as
 * `adder.add(...)` rather than a raw interfaceId and methodId, and a
 * server base turns an incoming Call back into a named method. The
 * parameter and result structs are ordinary generated structs, found by
 * id, so the stub only has to carry their dimensions.
 */
/** Every superclass, direct ones first, then each of their ancestors. */
function ancestorInterfaces(node: NodeAst, ctx: ModuleEmitContext): NodeAst[] {
  const out: NodeAst[] = [];
  const seen = new Set<bigint>();
  const walk = (n: NodeAst): void => {
    for (const s of n.superclasses ?? []) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const iface = ctx.byId.get(s.id);
      if (!iface) continue;
      out.push(iface);
      walk(iface);
    }
  };
  walk(node);
  return out;
}

/** A name from `node`'s module, qualified when that module is imported. */
function importedName(node: NodeAst, local: string, ctx: ModuleEmitContext): string {
  const fileId = ctx.ownerFileByNodeId.get(node.id);
  if (fileId === undefined || fileId === ctx.currentFileId) return local;
  const alias = ctx.importAliases.get(fileId);
  return alias ? `${alias}.${local}` : local;
}

function emitInterface(
  node: NodeAst,
  ctx: ModuleEmitContext,
  lines: string[],
): void {
  const methods = node.methods;
  if (!methods) return;
  const typeName = shortTypeName(node.displayName);
  const upper = upperSnake(typeName);

  lines.push(
    `/** Interface ${node.displayName}. */`,
    `export const ${upper}_INTERFACE_ID = 0x${node.id.toString(16)}n;`,
    paramNames(node).length > 0
      ? `export type ${typeName}_Capability<${paramNames(node)
          .map((name) => `${name} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`)
          .join(", ")}> = ${PTR} & ${H.CapnpBranded}<[${paramNames(node).join(", ")}]>;`
      : `export type ${typeName}_Capability = ${PTR};`,
    ``,
  );
  if (node.parameters && node.parameters.length > 0) {
    const params = node.parameters.map((p) => JSON.stringify(p)).join(", ");
    lines.push(`export const ${typeName}_typeParameters = [${params}] as const;`, ``);
  }

  // Method table: ordinal, and the shape of each struct the call moves.
  const dims = (id: bigint): { dw: number; pw: number } => {
    const n = ctx.byId.get(id);
    return {
      dw: n?.struct?.dataWordCount ?? 0,
      pw: n?.struct?.pointerCount ?? 0,
    };
  };

  lines.push(`export const ${typeName}_methods = {`);
  for (const m of methods) {
    const p = dims(m.paramStructType);
    const r = dims(m.resultStructType);
    lines.push(
      `  ${m.name}: { ordinal: ${m.ordinal},` +
        ` paramsDwords: ${p.dw}, paramsPwords: ${p.pw},` +
        ` resultsDwords: ${r.dw}, resultsPwords: ${r.pw},` +
        ` paramBrand: ${brandLiteral(m.paramBrand)},` +
        ` resultBrand: ${brandLiteral(m.resultBrand)},` +
        ` implicitParameters: [${(m.implicitParameters ?? [])
          .map((name) => JSON.stringify(name))
          .join(", ")}],` +
        ` streaming: ${m.streaming === true || m.resultStructType === 0x995f9a3377c0b16en} },`,
    );
  }
  lines.push(`} as const;`, ``);
  for (const m of methods) {
    emitApplied(`${upper}_${upperSnake(ident(m.name))}`, m.appliedAnnotations, lines);
  }
  emitApplied(upper, node.appliedAnnotations, lines);

  // Client: one method per schema method, sending on a connection. The
  // fields are declared and assigned, not written as parameter properties,
  // so that Node can run the module by removing its types.
  const sendCall = (indent: string): string[] =>
    [
      `sendCall(`,
      `  importedCapId: number,`,
      `  interfaceId: bigint,`,
      `  methodId: number,`,
      `  fillParams?: (params: ${STRUCT_BUILDER}) => void,`,
      `  paramsDwords?: number,`,
      `  paramsPwords?: number,`,
      `): number;`,
    ].map((line) => indent + line);
  lines.push(
    `/** Calls ${typeName} methods on an imported capability. */`,
    `export class ${typeName}Client {`,
    `  private readonly conn: {`,
    ...sendCall("    "),
    `  };`,
    `  private readonly importedCapId: number;`,
    ``,
    `  constructor(`,
    `    conn: {`,
    ...sendCall("      "),
    `    },`,
    `    importedCapId: number,`,
    `  ) {`,
    `    this.conn = conn;`,
    `    this.importedCapId = importedCapId;`,
    `  }`,
    ``,
  );
  const ancestors = ancestorInterfaces(node, ctx);
  const ownNames = new Set(methods.map((m) => m.name));
  const seenInherited = new Set<string>(ownNames);
  const inherited: Array<{ iface: NodeAst; method: MethodAst }> = [];
  for (const iface of ancestors) {
    for (const method of iface.methods ?? []) {
      if (seenInherited.has(method.name)) continue;
      seenInherited.add(method.name);
      inherited.push({ iface, method });
    }
  }
  const emitCall = (
    ownerName: string,
    methodsRef: string,
    idRef: string,
    methodName: string,
  ): void => {
    lines.push(
      `  /** Send ${ownerName}.${methodName}; returns the questionId. */`,
      `  ${methodName}(fillParams?: (params: ${STRUCT_BUILDER}) => void): number {`,
      `    const m = ${methodsRef}.${methodName};`,
      `    return this.conn.sendCall(`,
      `      this.importedCapId,`,
      `      ${idRef},`,
      `      m.ordinal,`,
      `      fillParams,`,
      `      m.paramsDwords,`,
      `      m.paramsPwords,`,
      `    );`,
      `  }`,
      ``,
    );
  };
  for (const m of methods) {
    emitCall(typeName, `${typeName}_methods`, `${upper}_INTERFACE_ID`, m.name);
  }
  for (const { iface, method } of inherited) {
    const ownerName = shortTypeName(iface.displayName);
    emitCall(
      ownerName,
      importedName(iface, `${ownerName}_methods`, ctx),
      importedName(iface, `${upperSnake(ownerName)}_INTERFACE_ID`, ctx),
      method.name,
    );
  }
  lines.push(`}`, ``);

  const directSupers = (node.superclasses ?? [])
    .map((s) => ctx.byId.get(s.id))
    .filter((n): n is NodeAst => n !== undefined);
  const singleNode = directSupers.length === 1 ? directSupers[0] : undefined;
  const extendsClause = singleNode
    ? ` extends ${importedName(singleNode, `${shortTypeName(singleNode.displayName)}Server`, ctx)}`
    : "";

  // Server: dispatch an incoming Call to a named method.
  lines.push(
    `/** Implement ${typeName} by extending this and overriding its methods. */`,
    `export abstract class ${typeName}Server${extendsClause} {`,
  );
  const declareMethod = (m: MethodAst, owner: NodeAst): void => {
    const clause = methodTypeParamClause(m, owner, ctx);
    const paramsType = structAliasType(m.paramStructType, m.paramBrand, ctx, owner, m);
    lines.push(
      `  abstract ${m.name}${clause}(params: ${paramsType}, results: ${STRUCT_BUILDER}): void;`,
    );
  };
  for (const m of methods) declareMethod(m, node);
  if (!singleNode) {
    for (const { iface, method } of inherited) declareMethod(method, iface);
  }
  lines.push(
    ``,
    `  /** Route one Call. Throws when the id or ordinal is not ours. */`,
    `  dispatch(`,
    `    interfaceId: bigint,`,
    `    methodId: number,`,
    `    params: ${PTR},`,
    `    results: ${STRUCT_BUILDER},`,
    `  ): void {`,
    `    if (interfaceId === ${upper}_INTERFACE_ID) {`,
    `      switch (methodId) {`,
  );
  for (const m of methods) {
    lines.push(
      `        case ${m.ordinal}:`,
      `          this.${m.name}(params, results);`,
      `          return;`,
    );
  }
  lines.push(
    `        default:`,
    unimplementedMethod(node),
    `      }`,
    `    }`,
  );
  if (singleNode) {
    const checks = ancestors
      .map((iface) => {
        const ownerName = shortTypeName(iface.displayName);
        const idRef = importedName(iface, `${upperSnake(ownerName)}_INTERFACE_ID`, ctx);
        return `interfaceId === ${idRef}`;
      })
      .join(" || ");
    if (checks.length > 0) {
      lines.push(
        `    if (${checks}) {`,
        `      super.dispatch(interfaceId, methodId, params, results);`,
        `      return;`,
        `    }`,
      );
    }
    lines.push(
      `    throw ${globalValue("Object")}.assign(new ${globalValue("Error")}(` +
        JSON.stringify(
          "Requested interface not implemented.; actualInterfaceName = " +
            node.displayName +
            "; requestedTypeId = ",
        ) +
        " + interfaceId), { type: \"unimplemented\" });",
    );
  } else {
    for (const iface of ancestors) {
      const ownerName = shortTypeName(iface.displayName);
      const idRef = importedName(iface, `${upperSnake(ownerName)}_INTERFACE_ID`, ctx);
      const mine = iface.methods ?? [];
      lines.push(
        `    if (interfaceId === ${idRef}) {`,
        `      switch (methodId) {`,
      );
      for (const m of mine) {
        lines.push(
          `        case ${m.ordinal}:`,
          `          this.${m.name}(params, results);`,
          `          return;`,
        );
      }
      lines.push(
        `        default:`,
        unimplementedMethod(iface),
        `      }`,
        `    }`,
      );
    }
    lines.push(
      `    throw ${globalValue("Object")}.assign(new ${globalValue("Error")}(` +
        JSON.stringify(
          "Requested interface not implemented.; actualInterfaceName = " + node.displayName + "; requestedTypeId = ",
        ) +
        " + interfaceId), { type: \"unimplemented\" });",
    );
  }
  lines.push(`  }`, `}`, ``);
}

/** Unknown method, naming the interface the call addressed. */
function unimplementedMethod(node: NodeAst): string {
  const prefix = JSON.stringify(
    "Method not implemented.; interfaceName = " +
      node.displayName +
      "; typeId = " +
      node.id.toString() +
      "; methodId = ",
  );
  return (
    `          throw ${globalValue("Object")}.assign(new ${globalValue("Error")}(` +
    prefix +
    " + methodId), { type: \"unimplemented\" });"
  );
}

/** Zero a group's slots so a union switch does not keep the previous arm. */
function groupZeroLines(typeId: bigint, ctx: ModuleEmitContext): string[] {
  const struct = ctx.byId.get(typeId)?.struct;
  const fields = struct?.fields ?? [];
  const lines: string[] = [];
  // A nested union's discriminant lives in the parent struct. Zero it with the group.
  if (struct !== undefined && struct.discriminantCount > 0) {
    lines.push(`  ptr.setU16(${struct.discriminantOffset * 2}, 0);`);
  }
  for (const field of fields) {
    if (field.group) {
      lines.push(...groupZeroLines(field.group.typeId, ctx));
      continue;
    }
    const slot = field.slot;
    if (!slot) continue;
    const which = slot.type.which;
    const byte = dataByteOffset(which, slot.offset);
    switch (which) {
      case "void":
        break;
      case "bool":
        lines.push(`  ptr.setBool(${slot.offset}, false, false);`);
        break;
      case "int8":
      case "uint8":
        lines.push(`  ptr.setU8(${byte}, 0);`);
        break;
      case "int16":
      case "uint16":
      case "enum":
        lines.push(`  ptr.setU16(${byte}, 0);`);
        break;
      case "int32":
      case "uint32":
        lines.push(`  ptr.setU32(${byte}, 0);`);
        break;
      case "float32":
        lines.push(`  ptr.setF32(${byte}, 0);`);
        break;
      case "int64":
      case "uint64":
        lines.push(`  ptr.setU64(${byte}, 0n);`);
        break;
      case "float64":
        lines.push(`  ptr.setF64(${byte}, 0);`);
        break;
      default:
        lines.push(`  ptr.clearPointer(${slot.offset});`);
        break;
    }
  }
  return lines;
}

function emitStruct(
  node: NodeAst,
  ctx: ModuleEmitContext,
  lines: string[],
): void {
  const s = node.struct;
  if (!s) return;
  const typeName = shortTypeName(node.displayName);
  const upper = upperSnake(typeName);

  lines.push(
    `/** Struct ${node.displayName}` +
      (s.isGroup ? " (group / union overlay)" : "") +
      `. */`,
  );
  lines.push(`export const ${upper}_DWORDS = ${s.dataWordCount};`);
  lines.push(`export const ${upper}_PWORDS = ${s.pointerCount};`);
  lines.push(`export const ${typeName}_dataWordCount = ${s.dataWordCount};`);
  lines.push(`export const ${typeName}_pointerCount = ${s.pointerCount};`);
  const names = effectiveParamNames(node, ctx);
  const owner = nodeWithParams(node, names);
  const ptrAlias = structAliasName(node, "Ptr", ctx.byId);
  const builderAlias = structAliasName(node, "Builder", ctx.byId);
  if (names.length > 0) {
    const clause = names
      .map((name) => `${name} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`)
      .join(", ");
    lines.push(
      `export type ${ptrAlias}<${clause}> = ${PTR} & ${H.CapnpBranded}<[${names.join(", ")}]>;`,
      `export type ${builderAlias}<${clause}> = ${STRUCT_BUILDER} & ${H.CapnpBranded}<[${names.join(", ")}]>;`,
    );
  } else {
    lines.push(`export type ${ptrAlias} = ${PTR};`, `export type ${builderAlias} = ${STRUCT_BUILDER};`);
  }
  if (names.length > 0) {
    const params = names.map((p) => JSON.stringify(p)).join(", ");
    lines.push(`export const ${typeName}_typeParameters = [${params}] as const;`);
  }

  let discriminantByte: number | undefined;
  if (s.discriminantCount > 0) {
    // discriminantOffset is in 16-bit units → byte offset * 2.
    const discByte = (s.discriminantOffset * 2) >>> 0;
    discriminantByte = discByte;
    lines.push(
      `/** Union discriminant byte offset (u16). */`,
      `export const ${typeName}_discriminantOffset = ${discByte};`,
      `export function ${typeName}_which${ownerGenericClause(owner)}(ptr: ${
        names.length > 0 ? `${ptrAlias}<${names.join(", ")}>` : PTR
      }): number {`,
      `  return ptr.getU16(${discByte});`,
      `}`,
    );
    // Arm tag constants from fields that carry a discriminant.
    const tags: { name: string; tag: number }[] = [];
    for (const f of s.fields) {
      if (f.discriminant !== NO_DISCRIMINANT) {
        tags.push({ name: ident(f.name), tag: f.discriminant });
      }
    }
    if (tags.length > 0) {
      lines.push(`export const ${typeName} = {`);
      for (const t of tags) {
        lines.push(`  ${t.name}: ${t.tag},`);
      }
      lines.push(`} as const;`);
      lines.push(
        `export type ${typeName} = (typeof ${typeName})[keyof typeof ${typeName}];`,
      );
    }
    lines.push(``);
  } else {
    lines.push(``);
  }

  for (const f of s.fields) {
    if (f.group) {
      // Group field: same Ptr as parent; which/getters live on the group node.
      const gName = ident(f.name);
      const initFn = `${typeName}_init${gName[0]!.toUpperCase()}${gName.slice(1)}`;
      const selectGroup =
        discriminantByte !== undefined && f.discriminant !== NO_DISCRIMINANT
          ? [`  ptr.setU16(${discriminantByte}, ${f.discriminant});`]
          : [];
      const recvType =
        names.length > 0 ? `${ptrAlias}<${names.join(", ")}>` : PTR;
      const cleared = groupZeroLines(f.group.typeId, ctx);
      lines.push(
        `/** Group field \`${f.name}\` — same wire Ptr as parent; see group node helpers. */`,
        `export function ${typeName}_get${gName[0]!.toUpperCase()}${gName.slice(1)}${ownerGenericClause(owner)}(ptr: ${recvType}): ${recvType} {`,
        `  return ptr;`,
        `}`,
        ``,
        `export function ${initFn}(ptr: ${STRUCT_BUILDER}): ${STRUCT_BUILDER} {`,
        ...cleared,
        ...selectGroup,
        `  return ptr;`,
        `}`,
        ``,
      );
      continue;
    }
    emitFieldGetter(owner, typeName, f, ctx, lines);
    emitFieldSetter(owner, typeName, f, discriminantByte, ctx, lines);
    emitApplied(`${upper}_${upperSnake(ident(f.name))}`, f.appliedAnnotations, lines);
  }
  for (const f of s.fields) {
    if (!f.group) continue;
    emitApplied(`${upper}_${upperSnake(ident(f.name))}`, f.appliedAnnotations, lines);
  }
  emitApplied(upper, node.appliedAnnotations, lines);
}

/**
 * Files that own a superclass of an emitted interface, including ancestors.
 * Those modules export the server class, method table, and interface id.
 */
function superclassOwnerFiles(
  nodes: NodeAst[],
  byId: Map<bigint, NodeAst>,
  ownerFileByNodeId: Map<bigint, bigint>,
  currentFileId: bigint,
): Set<bigint> {
  const owners = new Set<bigint>();
  const seen = new Set<bigint>();
  const walk = (id: bigint): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const owner = ownerFileByNodeId.get(id);
    if (owner !== undefined && owner !== 0n && owner !== currentFileId) owners.add(owner);
    const iface = byId.get(id);
    if (!iface) return;
    for (const s of iface.superclasses ?? []) walk(s.id);
  };
  for (const n of nodes) {
    for (const s of n.superclasses ?? []) walk(s.id);
  }
  return owners;
}

/**
 * Emit one TypeScript module source for a requested schema file.
 */
export function emitModuleSource(
  ast: CgrAst,
  schemaPath: string,
  fileId?: bigint,
): string {
  const resolvedId =
    fileId ??
    ast.requestedFiles.find((f) => f.filename === schemaPath)?.id ??
    ast.requestedFiles[0]?.id ??
    0n;

  const nodes =
    resolvedId === 0n
      ? ast.nodes.filter((n) => n.which !== "file")
      : nodesForFile(ast, resolvedId);
  // Every node, not just emitted ones: field and method types can refer to
  // imported nodes whose dimensions or aliases are still needed.
  const byId = new Map(ast.nodes.map((n) => [n.id, n]));
  const ownerFileByNodeId = buildOwnerFileMap(ast, byId);
  const requestedById = new Map(ast.requestedFiles.map((rf) => [rf.id, rf.filename]));
  const currentRequest = ast.requestedFiles.find((rf) => rf.id === resolvedId);
  const importNameById = new Map<bigint, string>();
  for (const imp of currentRequest?.imports ?? []) {
    if (!importNameById.has(imp.id)) importNameById.set(imp.id, imp.name);
  }
  const fileNameById = new Map<bigint, string>();
  for (const n of ast.nodes) {
    if (n.which === "file" && n.displayName) fileNameById.set(n.id, n.displayName);
  }
  const superclassOwners = superclassOwnerFiles(nodes, byId, ownerFileByNodeId, resolvedId);

  const referencedTypeIds = new Set<bigint>();
  for (const n of nodes) collectNodeTypeRefs(n, referencedTypeIds, byId);

  const valueImportOwners = new Set<bigint>();
  for (const typeId of referencedTypeIds) {
    const n = byId.get(typeId);
    if (n?.which !== "interface") continue;
    const owner = ownerFileByNodeId.get(typeId);
    if (owner !== undefined && owner !== resolvedId) valueImportOwners.add(owner);
  }

  const externalImports: Array<{ schemaPath: string; alias: string; fileId: bigint }> = [];
  const importAliases = new Map<bigint, string>();
  for (const typeId of referencedTypeIds) {
    const owner = ownerFileByNodeId.get(typeId);
    if (!owner || owner === 0n || owner === resolvedId) continue;
    if (importAliases.has(owner)) continue;
    let importSchema = requestedById.get(owner);
    if (importSchema === undefined && superclassOwners.has(owner)) {
      // capnpc-c++ includes RequestedFile.imports whose id was used.
      // An ancestor file that this file did not import still has a
      // display name, and the generated server names that file's bindings.
      importSchema = importNameById.get(owner) ?? fileNameById.get(owner);
    }
    if (!importSchema) continue;
    const alias = `__capnp_${owner.toString(16)}`;
    importAliases.set(owner, alias);
    externalImports.push({ schemaPath: importSchema, alias, fileId: owner });
  }

  // A type from a file that was not requested has no module to import.
  // Declare the pointer alias here so the reference type-checks. The short
  // name is the one capnpc-c++ would use inside that file's namespace. If
  // this file already has that name, qualify with the other file's stem,
  // then append "_" until the identifier is free (the keyword rename).
  const localExternalAliases: string[] = [];
  const externalAliasNames = new Map<bigint, string>();
  const usedAliasNames = new Set<string>();
  for (const n of nodes) {
    const short = shortTypeName(n.displayName);
    if (!short) continue;
    usedAliasNames.add(short);
    usedAliasNames.add(`${short}_Ptr`);
    usedAliasNames.add(structAliasName(n, "Ptr", byId));
    usedAliasNames.add(`${short}_Capability`);
    usedAliasNames.add(`${short}Client`);
    usedAliasNames.add(`${short}Server`);
  }
  const emittedIds = new Set(nodes.map((n) => n.id));
  let needsLocalGenericAlias = false;
  for (const typeId of referencedTypeIds) {
    const n = byId.get(typeId);
    if (!n || (n.which !== "struct" && n.which !== "interface")) continue;
    if (emittedIds.has(typeId)) continue;
    const owner = ownerFileByNodeId.get(typeId) ?? 0n;
    if (owner === resolvedId) continue;
    if (owner !== 0n && importAliases.has(owner)) continue;
    const suffix = n.which === "interface" ? "_Capability" : "_Ptr";
    const short = shortTypeName(n.displayName);
    let key = `${short}${suffix}`;
    if (usedAliasNames.has(key)) {
      key = `${schemaFileStem(n.displayName)}_${key}`;
      while (usedAliasNames.has(key)) key = `${key}_`;
    }
    usedAliasNames.add(key);
    externalAliasNames.set(typeId, key);
    const names = paramNames(n);
    if (names.length > 0) {
      needsLocalGenericAlias = true;
      const clause = names
        .map((name) => `${name} extends ${H.CapnpAnyPointer} = ${H.CapnpAnyPointer}`)
        .join(", ");
      localExternalAliases.push(
        `export type ${key}<${clause}> = ${PTR} & ${H.CapnpBranded}<[${names.join(", ")}]>;`,
      );
    } else {
      localExternalAliases.push(`export type ${key} = ${PTR};`);
    }
  }
  externalImports.sort((a, b) => a.schemaPath.localeCompare(b.schemaPath));

  const ctx: ModuleEmitContext = {
    byId,
    names: new AddedNames(),
    ownerFileByNodeId,
    currentFileId: resolvedId,
    importAliases,
    externalAliasNames,
  };

  const hasPointerFieldDefaults = nodes.some(
    (n) =>
      n.which === "struct" &&
      (n.struct?.fields ?? []).some((f) => !!fieldPointerDefaultBytes(f)),
  );
  const needsMessageImport =
    hasPointerFieldDefaults ||
    nodes.some(
      (n) => n.which === "const" && !!n.const && isPointerValue(n.const.value),
    );
  const needsPtrKindImport = nodes.some(
    (n) =>
      n.which === "struct" &&
      (n.struct?.fields ?? []).some((f) => {
        const which = f.slot?.type.which;
        return !!fieldPointerDefaultBytes(f) && which !== "struct" && which !== "list";
      }),
  );
  const needsAnyPointerWrappers = nodes.some(
    (n) =>
      n.which === "struct" &&
      (n.struct?.fields ?? []).some(
        (f) => f.slot?.type.which === "anyPointer",
      ),
  );

  const hasListFields = nodes.some(
    (n) =>
      n.which === "struct" &&
      (n.struct?.fields ?? []).some((f) => f.slot?.type.which === "list"),
  );

  const slotTypes = nodes.flatMap((n) =>
    n.which === "struct" ? (n.struct?.fields ?? []).flatMap((f) => (f.slot ? [f.slot.type] : [])) : [],
  );
  const readsCapabilities = slotTypes.some((t) => isCapabilityType(listLeaf(t)));
  const readsAnyPointers = slotTypes.some(
    (t) => listLeaf(t).which === "anyPointer" && !isCapabilityType(listLeaf(t)),
  );

  const pointerKinds = new Set(["text", "data", "struct", "interface", "anyPointer", "list"]);
  const hasPointerFields = nodes.some(
    (n) =>
      n.which === "struct" &&
      (n.struct?.fields ?? []).some((f) => pointerKinds.has(f.slot?.type.which ?? "")),
  );

  const lines: string[] = [];
  lines.push(`/**`);
  lines.push(` * Generated by @haozeke/capnpc-ts. Do not hand-edit.`);
  lines.push(` *`);
  lines.push(` * Source schema: ${schemaPath}`);
  lines.push(
    ` * CodeGeneratorRequest: nodes=${ast.nodes.length}, requestedFiles=${ast.requestedFiles.length}`,
  );
  lines.push(
    ` * File id: 0x${resolvedId.toString(16)} (emitted ${nodes.length} nested nodes)`,
  );
  lines.push(` *`);
  lines.push(
    ` * Enums are const maps (Bun strip-safe). UInt64/Int64 use getU64/bigint.`,
  );
  lines.push(` */`);
  lines.push(``);
  // StructBuilder is referenced by generated setters and interface stubs.
  // Keep enum-only modules free of an unused type import.
  const hasInterface = nodes.some((n) => n.which === "interface");
  const hasStruct = nodes.some((n) => n.which === "struct");
  lines.push(
    hasPointerFields
      ? `import type { Orphan as __capnp_Orphan, ${runtimeImport("Ptr")}, ${runtimeImport("StructBuilder")} } from "@haozeke/capnp";`
      : hasInterface || hasStruct
        ? `import type { ${runtimeImport("Ptr")}, ${runtimeImport("StructBuilder")} } from "@haozeke/capnp";`
        : `import type { ${runtimeImport("Ptr")} } from "@haozeke/capnp";`,
  );
  const runtimeValueImports: string[] = [];
  if (hasListFields) {
    runtimeValueImports.push(
      "ElemSize as __capnp_ElemSize",
      "ListBuilder as __capnp_ListBuilder",
      "ListReader as __capnp_ListReader",
    );
  }
  if (readsAnyPointers) runtimeValueImports.push("AnyPointerReader as __capnp_AnyPointerReader");
  if (readsCapabilities) {
    runtimeValueImports.push(
      "CapabilityReader as __capnp_CapabilityReader",
      "readCapability as __capnp_readCapability",
    );
  }
  if (needsMessageImport) runtimeValueImports.push(runtimeImport("CapnpMessage"));
  if (needsPtrKindImport) runtimeValueImports.push(runtimeImport("PtrKind"));
  if (runtimeValueImports.length > 0) {
    lines.push(
      `import { ${runtimeValueImports.join(", ")} } from "@haozeke/capnp";`,
    );
  }
  for (const imp of externalImports) {
    const kind = valueImportOwners.has(imp.fileId) ? "import" : "import type";
    lines.push(
      `${kind} * as ${imp.alias} from ${JSON.stringify(`./${outputNameForSchema(imp.schemaPath)}`)};`,
    );
  }
  lines.push(GLOBAL_ALIASES, ``);
  lines.push(
    `export const __capnpcTsMeta = {`,
    `  schemaPath: ${JSON.stringify(schemaPath)},`,
    `  nodeCount: ${ast.nodes.length},`,
    `  requestedFileCount: ${ast.requestedFiles.length},`,
    `  fileId: 0x${resolvedId.toString(16)}n,`,
    `  emittedNodes: ${nodes.length},`,
    `} as const;`,
    ``,
  );
  const fileNode = ast.nodes.find((n) => n.id === resolvedId && n.which === "file");
  emitApplied("FILE", fileNode?.appliedAnnotations, lines);
  const needsBrandHelpers =
    needsLocalGenericAlias ||
    nodes.some((n) => (n.parameters?.length ?? 0) > 0 || nodeMentionsBrand(n));
  if (needsAnyPointerWrappers || needsBrandHelpers) {
    lines.push(
      `export type ${H.CapnpAnyPointer} = ${PTR};`,
      `export type ${H.CapnpAnyStruct} = ${PTR};`,
      `export type ${H.CapnpAnyList} = ${PTR};`,
      `export type ${H.CapnpCapability} = ${PTR};`,
    );
    if (needsBrandHelpers) {
      lines.push(
        `export type ${H.CapnpBranded}<T> = { readonly __capnpBrand?: T };`,
        `export type ${H.CapnpText} = ${PTR};`,
        `export type ${H.CapnpData} = ${PTR};`,
        `export type ${H.CapnpList}<T = ${H.CapnpAnyPointer}> = ${PTR} & ${H.CapnpBranded}<[T]>;`,
      );
    }
    lines.push(``);
  }
  if (localExternalAliases.length > 0) {
    lines.push(...localExternalAliases, ``);
  }

  // Enums first (referenced by struct field comments / types).
  for (const n of nodes) {
    if (n.which === "enum") emitEnum(n, lines);
  }
  for (const n of nodes) {
    if (n.which === "const") emitConst(n, ctx.names, lines);
  }
  for (const n of nodes) {
    if (n.which === "annotation") emitAnnotation(n, lines);
  }
  for (const n of nodes) {
    if (n.which === "struct") emitStruct(n, ctx, lines);
  }

  for (const n of nodes) {
    if (n.which === "interface") emitInterface(n, ctx, lines);
  }

  return resolveGlobals(ctx.names.resolve(lines.join("\n")));
}

// ---------------------------------------------------------------------------
// Public write API
// ---------------------------------------------------------------------------

/**
 * Write typed modules for each requested file under `outDir` (default cwd).
 */
export function emitFromAst(
  ast: CgrAst,
  outDir: string = process.cwd(),
): EmitResult {
  const written: string[] = [];
  const files =
    ast.requestedFiles.length > 0
      ? ast.requestedFiles
      : [{ id: 0n, filename: "codegen-request.capnp" }];

  for (const rf of files) {
    const schemaPath = rf.filename || "codegen-request.capnp";
    const name = outputNameForSchema(schemaPath);
    const dest = join(outDir, name);
    const src = emitModuleSource(ast, schemaPath, rf.id);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, src, "utf8");
    written.push(dest);
  }

  return { written };
}

/**
 * Single-module string emit (tests / dry-run). Prefers first requested filename.
 */
export function emitSourceString(ast: CgrAst): string {
  const schemaPath =
    ast.requestedFiles[0]?.filename ?? "codegen-request.capnp";
  const fileId = ast.requestedFiles[0]?.id;
  return emitModuleSource(ast, schemaPath, fileId);
}

// ---------------------------------------------------------------------------
// Backward-compat aliases (summary-only callers during migration)
// ---------------------------------------------------------------------------

import type { CgrSummary } from "./cgr-walk.ts";

/**
 * @deprecated Prefer emitFromAst(walkCgr(...)). Summary-only path cannot emit
 * typed getters; writes a minimal meta module for smoke continuity.
 */
export function emitStubModule(
  summary: CgrSummary,
  schemaPath: string,
): string {
  const out = outputNameForSchema(schemaPath);
  return [
    `/**`,
    ` * Generated by @haozeke/capnpc-ts (meta-only; no AST). Do not hand-edit.`,
    ` *`,
    ` * Source schema: ${schemaPath}`,
    ` * CodeGeneratorRequest: nodes=${summary.nodeCount}, requestedFiles=${summary.requestedFileCount}`,
    ` *`,
    ` * Call emitFromAst with a full CGR walk for typed struct/enum emit.`,
    ` */`,
    ``,
    `// Output target: ${out}`,
    `export const __capnpcTsMeta = {`,
    `  schemaPath: ${JSON.stringify(schemaPath)},`,
    `  nodeCount: ${summary.nodeCount},`,
    `  requestedFileCount: ${summary.requestedFileCount},`,
    `} as const;`,
    ``,
  ].join("\n");
}

/** @deprecated Prefer emitFromAst. */
export function emitFromSummary(
  summary: CgrSummary,
  outDir: string = process.cwd(),
): EmitResult {
  const written: string[] = [];
  const paths =
    summary.requestedFilenames.length > 0
      ? summary.requestedFilenames
      : ["codegen-request.capnp"];

  for (const schemaPath of paths) {
    const name = outputNameForSchema(schemaPath || "codegen-request.capnp");
    const dest = join(outDir, name);
    const src = emitStubModule(summary, schemaPath || "(unknown)");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, src, "utf8");
    written.push(dest);
  }

  return { written };
}

/**
 * Cap'n Proto dynamic value reader/builder API (models capnp/dynamic.h).
 *
 * Manipulates messages through runtime StructSchema, EnumSchema, ListSchema,
 * InterfaceSchema, ConstSchema, and AppliedAnnotation handles without static
 * code generation, preserving Cap'n Proto wire defaults and schema evolution.
 */

import {
  BuilderPointer,
  MessageBuilder,
  Orphan,
  StructBuilder,
} from "./builder.ts";
import { writeData, writeTextBytes } from "./blob.ts";
import { deepCopyPtrToSlot } from "./copy.ts";
import {
  isRecoveredDefault,
  markRecoveredDefault,
  recoveries,
  recoveringCopyRead,
  withCopyOnly,
} from "./copy-reads.ts";
import { nestingLimitMessage } from "./limits.ts";
import { hiOf, loOf } from "./halves.ts";
import { writeCap, zeroObject, zeroPointerAndFars } from "./zero-object.ts";
import {
  bitsToF32,
  bitsToF64,
  f32ToBits,
  f64ToBits,
  loadU16,
  loadU32,
  loadU64,
  storeU16,
  storeU32,
  storeU64,
} from "./endian.ts";
import {
  CapnpError,
  ElemSize,
  PtrKind,
  WORD_BYTES,
  WireKind,
  assertCapnp,
  assertDataBlobSize,
  assertListElementCount,
  assertTextBlobSize,
  compositeContentWords,
  listStepBits,
  primitiveBodySize,
  structDataFieldInRange,
} from "./kinds.ts";
import { Message, Ptr } from "./message.ts";
import {
  CAP_WORD_NOT_A_CAPABILITY,
  CAP_WORD_NULL,
  capabilityIndexWord,
} from "./readers.ts";
import { type MessageSize, totalSize } from "./size.ts";
import { wpCompositeElementCount } from "./pointer.ts";
import {
  AppliedAnnotation,
  ConstSchema,
  EnumSchema,
  Enumerant,
  InterfaceMethod,
  InterfaceSchema,
  ListSchema,
  type SchemaValue,
  StructField,
  StructSchema,
  Type,
  TypeKind,
} from "./schema.ts";
import { decodeUtf8, encodeUtf8, textNotNulMessage } from "./wire-text.ts";
import {
  allocCompositeAtSlot,
  assertWritableListKind,
  assertWritablePrimitiveListShape,
  assertWritableStructListShape,
  builderMessageView,
  upgradeStructListAt,
} from "./list-write.ts";

export const HasMode = {
  NON_NULL: "nonNull",
  NON_DEFAULT: "nonDefault",
} as const;
export type HasMode = (typeof HasMode)[keyof typeof HasMode];

export const DynamicValueType = {
  UNKNOWN: "unknown",
  VOID: "void",
  BOOL: "bool",
  INT: "int",
  UINT: "uint",
  FLOAT: "float",
  TEXT: "text",
  DATA: "data",
  LIST: "list",
  ENUM: "enum",
  STRUCT: "struct",
  CAPABILITY: "capability",
  ANY_POINTER: "anyPointer",
} as const;
export type DynamicValueType =
  (typeof DynamicValueType)[keyof typeof DynamicValueType];

const INT8_MIN = -128n;
const INT8_MAX = 127n;
const INT16_MIN = -32768n;
const INT16_MAX = 32767n;
const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const UINT8_MAX = 255n;
const UINT16_MAX = 65535n;
const UINT32_MAX = 4294967295n;
const UINT64_MAX = 18446744073709551615n;

const EMPTY_BYTES = new Uint8Array(0);
const NOT_A_CAPABILITY =
  "Schema mismatch: Message contains non-capability pointer where capability pointer was expected.";
/** The capability C++ reads from a pointer of another kind once the error is reported. */
const NOT_A_CAPABILITY_HOOK: DynamicCapabilityHook = {
  call() {
    throw new CapnpError("FAILED", "Calling capability extracted from a non-capability pointer.");
  },
};
/** The capability C++ reads from a capability pointer that the cap table does not hold. */
const INVALID_CAPABILITY_HOOK: DynamicCapabilityHook = {
  call() {
    throw new CapnpError("FAILED", "Calling invalid capability pointer.");
  },
};
const ZERO_SEGMENT = new Uint8Array(8);

function emptyMessageView(): Message {
  return Message.fromSegments([ZERO_SEGMENT], {
    traversalWords: 1_073_741_824,
    depthLimit: 256,
  });
}

function checkSignedRange(v: bigint, min: bigint, max: bigint, label: string): void {
  if (!(v >= min && v <= max)) throw new CapnpError("ARG", `value ${v} out of range for ${label}`);
}

function checkUnsignedRange(v: bigint, max: bigint, label: string): void {
  if (!(v >= 0n && v <= max)) throw new CapnpError("ARG", `value ${v} out of range for ${label}`);
}

function toBigIntChecked(v: number | bigint, label: string): bigint {
  if (typeof v === "bigint") return v;
  assertCapnp(
    Number.isFinite(v) && Math.trunc(v) === v,
    "ARG",
    `non-integer ${v} for ${label}`,
  );
  return BigInt(v);
}

/** Dynamic enum value pairing an EnumSchema with a 16-bit wire ordinal. */
export class DynamicEnum {
  readonly schema: EnumSchema;
  readonly raw: number;

  constructor(schema: EnumSchema, raw: number) {
    assertCapnp(
      Number.isInteger(raw) && raw >= 0 && raw <= 0xffff,
      "ARG",
      `invalid enum ordinal ${raw}`,
    );
    this.schema = schema;
    this.raw = raw & 0xffff;
  }

  static fromEnumerant(enumerant: Enumerant): DynamicEnum {
    return new DynamicEnum(enumerant.getContainingEnum(), enumerant.getOrdinal());
  }

  getSchema(): EnumSchema {
    return this.schema;
  }

  getRaw(): number {
    return this.raw;
  }

  getEnumerant(): Enumerant | null {
    const list = this.schema.getEnumerants();
    return this.raw < list.length ? (list[this.raw] ?? null) : null;
  }

  getName(): string | null {
    return this.getEnumerant()?.name ?? null;
  }
}

export interface DynamicCapabilityHook {
  call(
    interfaceId: bigint,
    methodId: number,
    params: DynamicStructReader,
    paramSchema: StructSchema,
    resultSchema: StructSchema,
  ): Promise<DynamicStructReader> | DynamicStructReader;
}

/** Abstract base for dynamically-typed capability servers. */
export abstract class DynamicCapabilityServer {
  readonly schema: InterfaceSchema;

  constructor(schema: InterfaceSchema) {
    this.schema = schema;
  }

  getSchema(): InterfaceSchema {
    return this.schema;
  }

  abstract call(
    method: InterfaceMethod,
    params: DynamicStructReader,
    results: DynamicStructBuilder,
  ): Promise<void> | void;

  async dispatchCall(
    interfaceId: bigint,
    methodId: number,
    paramsPtr: Ptr,
  ): Promise<DynamicStructReader> {
    const targetIface = this.schema.findSuperclass(interfaceId);
    assertCapnp(
      targetIface !== null,
      "UNSUPPORTED",
      `interface 0x${interfaceId.toString(16)} not implemented by ${this.schema.getShortDisplayName()}`,
    );
    const methods = targetIface.getMethods();
    assertCapnp(
      methodId >= 0 && methodId < methods.length,
      "UNSUPPORTED",
      `method ordinal ${methodId} out of range on ${targetIface.getShortDisplayName()}`,
    );
    const method = methods[methodId]!;
    const params = new DynamicStructReader(method.getParamType(), paramsPtr);
    const outBuilder = new MessageBuilder();
    const resBuilder = initDynamicRoot(outBuilder, method.getResultType());
    await this.call(method, params, resBuilder);
    return resBuilder.asReader();
  }
}

/** Dynamically-typed capability client handle (wire cap index and optional dispatch hook). */
export class DynamicCapabilityClient {
  readonly schema: InterfaceSchema;
  readonly capIndex: number | null;
  readonly server: DynamicCapabilityServer | null;
  readonly hook: DynamicCapabilityHook | null;

  constructor(
    schema: InterfaceSchema,
    target?: number | DynamicCapabilityServer | null,
    hook?: DynamicCapabilityHook | null,
  ) {
    this.schema = schema;
    if (target instanceof DynamicCapabilityServer) {
      assertCapnp(
        target.getSchema().extends(schema),
        "KIND",
        `server ${target.getSchema().getShortDisplayName()} does not extend ${schema.getShortDisplayName()}`,
      );
      this.capIndex = 0;
      this.server = target;
      this.hook = hook ?? null;
    } else {
      this.capIndex = typeof target === "number" ? target >>> 0 : null;
      this.server = null;
      this.hook = hook ?? null;
    }
  }

  get isNull(): boolean {
    return this.capIndex === null && this.server === null && this.hook === null;
  }

  getSchema(): InterfaceSchema {
    return this.schema;
  }

  getCapIndex(): number | null {
    return this.capIndex;
  }

  upcast(requestedSchema: InterfaceSchema): DynamicCapabilityClient {
    assertCapnp(
      this.schema.extends(requestedSchema),
      "KIND",
      `${this.schema.getShortDisplayName()} does not extend ${requestedSchema.getShortDisplayName()}`,
    );
    return new DynamicCapabilityClient(
      requestedSchema,
      this.server ?? this.capIndex,
      this.hook,
    );
  }

  castAs(requestedSchema: InterfaceSchema): DynamicCapabilityClient {
    return new DynamicCapabilityClient(
      requestedSchema,
      this.server ?? this.capIndex,
      this.hook,
    );
  }

  async call(
    methodOrName: InterfaceMethod | string,
    buildParams?: (params: DynamicStructBuilder) => void,
  ): Promise<DynamicStructReader> {
    const method =
      typeof methodOrName === "string"
        ? this.schema.getMethodByName(methodOrName)
        : methodOrName;
    assertCapnp(
      this.schema.extends(method.getContainingInterface()),
      "ARG",
      `method ${method.name} does not belong to ${this.schema.getShortDisplayName()}`,
    );
    const paramMsg = new MessageBuilder();
    const paramBuilder = initDynamicRoot(paramMsg, method.getParamType());
    if (buildParams) buildParams(paramBuilder);
    const paramReader = paramBuilder.asReader();

    if (this.server) {
      return this.server.dispatchCall(
        method.getContainingInterface().id,
        method.getOrdinal(),
        paramReader.ptr,
      );
    }
    if (this.hook) {
      return await this.hook.call(
        method.getContainingInterface().id,
        method.getOrdinal(),
        paramReader,
        method.getParamType(),
        method.getResultType(),
      );
    }
    throw new CapnpError("UNSUPPORTED", "capability client has no active hook");
  }
}

export namespace DynamicCapability {
  export type Client = DynamicCapabilityClient;
  export type Server = DynamicCapabilityServer;
}

export const DynamicCapability = {
  Client: DynamicCapabilityClient,
  Server: DynamicCapabilityServer,
} as const;

export type DynamicSetValue =
  | DynamicValueReader
  | DynamicValueBuilder
  | DynamicStructReader
  | DynamicStructBuilder
  | DynamicListReader
  | DynamicListBuilder
  | DynamicEnum
  | DynamicCapabilityClient
  | DynamicCapabilityServer
  | Ptr
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | readonly DynamicSetValue[]
  | null
  | undefined;

let anyPointerPayload: (v: DynamicValueReader) => Ptr | AnyPointerField;

/** Read-only tagged dynamic value (models capnp::DynamicValue::Reader). */
export class DynamicValueReader {
  readonly type: DynamicValueType;
  private readonly payload: unknown;
  /** The exact Text bytes (without the NUL), kept because Text need not be UTF-8. */
  private readonly textBytes: Uint8Array | undefined;
  /** Exact IEEE-754 float64 bits when known, preserving NaN sign and payload. */
  private readonly float64Bits: bigint | undefined;
  /** Exact IEEE-754 float32 bits when known, preserving NaN sign and payload. */
  private readonly float32Bits: number | undefined;

  private constructor(
    type: DynamicValueType,
    payload: unknown,
    textBytes?: Uint8Array,
    float64Bits?: bigint,
    float32Bits?: number,
  ) {
    this.type = type;
    this.payload = payload;
    this.textBytes = textBytes;
    this.float64Bits = float64Bits;
    this.float32Bits = float32Bits;
  }

  static readonly UNKNOWN = new DynamicValueReader(DynamicValueType.UNKNOWN, null);
  static readonly VOID = new DynamicValueReader(DynamicValueType.VOID, undefined);

  static fromBool(v: boolean): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.BOOL, v);
  }

  static fromInt(v: number | bigint): DynamicValueReader {
    const b = toBigIntChecked(v, "int");
    checkSignedRange(b, INT64_MIN, INT64_MAX, "Int64");
    return new DynamicValueReader(DynamicValueType.INT, b);
  }

  static fromUInt(v: number | bigint): DynamicValueReader {
    const b = toBigIntChecked(v, "uint");
    checkUnsignedRange(b, UINT64_MAX, "UInt64");
    return new DynamicValueReader(DynamicValueType.UINT, b);
  }

  static fromFloat(v: number): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.FLOAT, v);
  }

  /** Float64 from exact IEEE-754 bits, preserving NaN sign and payload. */
  static fromFloat64Bits(bits: bigint): DynamicValueReader {
    const raw = BigInt.asUintN(64, bits);
    return new DynamicValueReader(
      DynamicValueType.FLOAT,
      bitsToF64(raw),
      undefined,
      raw,
      undefined,
    );
  }

  /** Float32 from exact IEEE-754 bits, preserving NaN sign and payload. */
  static fromFloat32Bits(bits: number): DynamicValueReader {
    const raw = bits >>> 0;
    return new DynamicValueReader(
      DynamicValueType.FLOAT,
      bitsToF32(raw),
      undefined,
      undefined,
      raw,
    );
  }

  static fromText(v: string): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.TEXT, v);
  }

  /** Text from raw bytes; `asText()` decodes them lossily, `asTextBytes()` keeps them. */
  static fromTextBytes(bytes: Uint8Array): DynamicValueReader {
    return new DynamicValueReader(
      DynamicValueType.TEXT,
      decodeUtf8(bytes, 0, bytes.length),
      bytes,
    );
  }

  static fromData(v: Uint8Array): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.DATA, v);
  }

  static fromEnum(v: DynamicEnum): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.ENUM, v);
  }

  static fromStruct(v: DynamicStructReader): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.STRUCT, v);
  }

  static fromList(v: DynamicListReader): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.LIST, v);
  }

  static fromCapability(v: DynamicCapabilityClient): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.CAPABILITY, v);
  }

  static fromAnyPointer(v: Ptr): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.ANY_POINTER, v);
  }

  /**
   * AnyPointer field `index` of `parent`, which is not followed until it is
   * read, like the C++ `AnyPointer::Reader` that `DynamicStruct::Reader::get`
   * returns.
   * @internal
   */
  static fromAnyPointerField(parent: Ptr, index: number): DynamicValueReader {
    return new DynamicValueReader(DynamicValueType.ANY_POINTER, new AnyPointerField(parent, index));
  }

  static fromConst(constant: ConstSchema): DynamicValueReader {
    return schemaValueToDynamic(constant.rawValue, constant.getType());
  }

  static fromAnnotation(annotation: AppliedAnnotation): DynamicValueReader {
    return schemaValueToDynamic(annotation.rawValue, annotation.getType());
  }

  getType(): DynamicValueType {
    return this.type;
  }

  asVoid(): undefined {
    assertCapnp(this.type === DynamicValueType.VOID, "KIND", `expected void, got ${this.type}`);
    return undefined;
  }

  asBool(): boolean {
    assertCapnp(this.type === DynamicValueType.BOOL, "KIND", `expected bool, got ${this.type}`);
    return this.payload as boolean;
  }

  private asSignedBigInt(min: bigint, max: bigint, label: string): bigint {
    if (this.type === DynamicValueType.INT || this.type === DynamicValueType.UINT) {
      const b = this.payload as bigint;
      checkSignedRange(b, min, max, label);
      return b;
    }
    if (this.type === DynamicValueType.FLOAT) {
      const f = this.payload as number;
      assertCapnp(Number.isFinite(f) && Math.trunc(f) === f, "ARG", `non-integer float ${f} for ${label}`);
      const b = BigInt(f);
      checkSignedRange(b, min, max, label);
      return b;
    }
    throw new CapnpError("KIND", `expected integer for ${label}, got ${this.type}`);
  }

  private asUnsignedBigInt(max: bigint, label: string): bigint {
    if (this.type === DynamicValueType.INT || this.type === DynamicValueType.UINT) {
      const b = this.payload as bigint;
      checkUnsignedRange(b, max, label);
      return b;
    }
    if (this.type === DynamicValueType.FLOAT) {
      const f = this.payload as number;
      assertCapnp(Number.isFinite(f) && f >= 0 && Math.trunc(f) === f, "ARG", `non-integer float ${f} for ${label}`);
      const b = BigInt(f);
      checkUnsignedRange(b, max, label);
      return b;
    }
    throw new CapnpError("KIND", `expected unsigned integer for ${label}, got ${this.type}`);
  }

  asInt8(): number {
    return Number(this.asSignedBigInt(INT8_MIN, INT8_MAX, "Int8"));
  }

  asInt16(): number {
    return Number(this.asSignedBigInt(INT16_MIN, INT16_MAX, "Int16"));
  }

  asInt32(): number {
    return Number(this.asSignedBigInt(INT32_MIN, INT32_MAX, "Int32"));
  }

  asInt64(): bigint {
    return this.asSignedBigInt(INT64_MIN, INT64_MAX, "Int64");
  }

  asUInt8(): number {
    return Number(this.asUnsignedBigInt(UINT8_MAX, "UInt8"));
  }

  asUInt16(): number {
    return Number(this.asUnsignedBigInt(UINT16_MAX, "UInt16"));
  }

  asUInt32(): number {
    return Number(this.asUnsignedBigInt(UINT32_MAX, "UInt32"));
  }

  asUInt64(): bigint {
    return this.asUnsignedBigInt(UINT64_MAX, "UInt64");
  }

  asBigInt(): bigint {
    if (this.type === DynamicValueType.INT || this.type === DynamicValueType.UINT) {
      return this.payload as bigint;
    }
    throw new CapnpError("KIND", `expected 64-bit integer, got ${this.type}`);
  }

  asFloat32(): number {
    return Math.fround(this.asFloat64());
  }

  /** IEEE-754 binary32 bits, preserving NaN sign and narrowed payload when carried. */
  asFloat32Bits(): number {
    if (this.type === DynamicValueType.FLOAT) {
      if (this.float32Bits !== undefined) return this.float32Bits;
      if (this.float64Bits !== undefined) {
        const exp = this.float64Bits & 0x7ff0000000000000n;
        const frac = this.float64Bits & 0x000fffffffffffffn;
        if (exp === 0x7ff0000000000000n && frac !== 0n) {
          const sign = (this.float64Bits & 0x8000000000000000n) !== 0n ? 0x80000000 : 0;
          const payload = Number(frac >> 29n) | 0x00400000;
          return (sign | 0x7f800000 | payload) >>> 0;
        }
      }
    }
    return f32ToBits(this.asFloat32());
  }

  asFloat64(): number {
    if (this.type === DynamicValueType.FLOAT) {
      return this.payload as number;
    }
    if (this.type === DynamicValueType.INT || this.type === DynamicValueType.UINT) {
      return Number(this.payload as bigint);
    }
    throw new CapnpError("KIND", `expected float, got ${this.type}`);
  }

  /** IEEE-754 binary64 bits, preserving NaN sign and payload when carried. */
  asFloat64Bits(): bigint {
    if (this.type === DynamicValueType.FLOAT) {
      if (this.float64Bits !== undefined) return this.float64Bits;
      if (this.float32Bits !== undefined) {
        const exp = this.float32Bits & 0x7f800000;
        const frac = this.float32Bits & 0x007fffff;
        if (exp === 0x7f800000 && frac !== 0) {
          const sign = (this.float32Bits & 0x80000000) !== 0 ? 0x8000000000000000n : 0n;
          const payload = (BigInt(frac) << 29n) | 0x0008000000000000n;
          return sign | 0x7ff0000000000000n | payload;
        }
      }
    }
    return f64ToBits(this.asFloat64());
  }

  asNumber(): number {
    if (this.type === DynamicValueType.FLOAT) return this.payload as number;
    if (this.type === DynamicValueType.INT || this.type === DynamicValueType.UINT) {
      return Number(this.payload as bigint);
    }
    throw new CapnpError("KIND", `expected numeric value, got ${this.type}`);
  }

  asText(): string {
    assertCapnp(this.type === DynamicValueType.TEXT, "KIND", `expected text, got ${this.type}`);
    return this.payload as string;
  }

  /** The Text bytes as stored on the wire, without the NUL. */
  asTextBytes(): Uint8Array {
    assertCapnp(this.type === DynamicValueType.TEXT, "KIND", `expected text, got ${this.type}`);
    return this.textBytes ?? encodeUtf8(this.payload as string);
  }

  asData(): Uint8Array {
    assertCapnp(this.type === DynamicValueType.DATA, "KIND", `expected data, got ${this.type}`);
    return this.payload as Uint8Array;
  }

  asEnum(): DynamicEnum {
    assertCapnp(this.type === DynamicValueType.ENUM, "KIND", `expected enum, got ${this.type}`);
    return this.payload as DynamicEnum;
  }

  asStruct(): DynamicStructReader {
    assertCapnp(this.type === DynamicValueType.STRUCT, "KIND", `expected struct, got ${this.type}`);
    return this.payload as DynamicStructReader;
  }

  asList(): DynamicListReader {
    assertCapnp(this.type === DynamicValueType.LIST, "KIND", `expected list, got ${this.type}`);
    return this.payload as DynamicListReader;
  }

  asCapability(): DynamicCapabilityClient {
    assertCapnp(
      this.type === DynamicValueType.CAPABILITY,
      "KIND",
      `expected capability, got ${this.type}`,
    );
    return this.payload as DynamicCapabilityClient;
  }

  /**
   * The `PtrKind` of an AnyPointer value, like C++
   * `AnyPointer::Reader::getPointerType`. Far pointers are followed, but the
   * target object is not read, so a pointer past the end of its segment
   * still gives its kind. Throws `KIND` for a value of another type.
   */
  getPointerType(): number {
    assertCapnp(
      this.type === DynamicValueType.ANY_POINTER,
      "KIND",
      `expected anyPointer, got ${this.type}`,
    );
    const v = this.payload as Ptr | AnyPointerField;
    return v instanceof AnyPointerField ? v.parent.pointerTypeP(v.index) : v.kind;
  }

  /**
   * The pointer of an AnyPointer, struct or list value. An AnyPointer field
   * is followed here, so a pointer that fails a check throws now.
   */
  static {
    anyPointerPayload = (v) => v.payload as Ptr | AnyPointerField;
  }

  asAnyPointer(): Ptr {
    if (this.type === DynamicValueType.ANY_POINTER) {
      const v = this.payload as Ptr | AnyPointerField;
      return v instanceof AnyPointerField ? v.resolve() : v;
    }
    if (this.type === DynamicValueType.STRUCT) {
      return (this.payload as DynamicStructReader).ptr;
    }
    if (this.type === DynamicValueType.LIST) {
      return (this.payload as DynamicListReader).ptr;
    }
    throw new CapnpError("KIND", `expected pointer value, got ${this.type}`);
  }

  /**
   * The target of an AnyPointer value read as `target`, like C++
   * `AnyPointer::Reader::getAs<T>()`. A struct, list, Text, Data or
   * capability read runs the checks of that read: a pointer of another
   * kind, a list of another element size, or a target that fails a bounds,
   * far pointer, traversal or nesting check throws, or with
   * `Message.onRecoverable` set is reported there and reads as the empty
   * default. An AnyPointer target returns this value.
   */
  getAs(target: Type | StructSchema | ListSchema | InterfaceSchema): DynamicValueReader {
    assertCapnp(
      this.type === DynamicValueType.ANY_POINTER,
      "KIND",
      `expected anyPointer, got ${this.type}`,
    );
    const type =
      target instanceof Type
        ? target
        : target instanceof StructSchema
          ? Type.fromStruct(target)
          : target instanceof ListSchema
            ? Type.fromList(target)
            : Type.fromInterface(target);
    const v = this.payload as Ptr | AnyPointerField;
    const parent = v instanceof AnyPointerField ? v.parent : v;
    const before = recoveries.count;
    switch (type.whichCode) {
      case TypeKind.Struct: {
        const p = recoveredRead(readAnyAs(v, "struct"), parent, before);
        return DynamicValueReader.fromStruct(new DynamicStructReader(type.asStruct(), p));
      }
      case TypeKind.List: {
        const size = expectedListSize(type.asList().getElementType().whichCode);
        const p = recoveredRead(readAnyAs(v, "list", size), parent, before);
        return DynamicValueReader.fromList(new DynamicListReader(type.asList(), p));
      }
      case TypeKind.Text:
        return DynamicValueReader.fromTextBytes(readPtrAsTextBytes(readAnyAs(v, "text")));
      case TypeKind.Data:
        return DynamicValueReader.fromData(readPtrAsData(readAnyAs(v, "data"), EMPTY_BYTES));
      case TypeKind.Interface:
        return DynamicValueReader.fromCapability(readAnyAsCapability(v, type.asInterface()));
      case TypeKind.AnyPointer:
        return this;
      default:
        throw new CapnpError("ARG", `getAs needs a pointer type, got ${type.which}`);
    }
  }
}

/** `getAs` of a struct, list, Text or Data target. */
function readAnyAs(
  v: Ptr | AnyPointerField,
  expected: "struct" | "list" | "text" | "data",
  elementSize?: number,
): Ptr {
  if (v instanceof AnyPointerField) return v.readAs(expected, elementSize);
  const p = v.asKind(expected, elementSize);
  return expected === "list" && !listWithinNesting(p, 2277) ? Ptr.nullPtr(p.msg, p.seg, 0, p.depth) : p;
}

/** `getAs` of a capability target, which reads the pointer word without following it. */
function readAnyAsCapability(v: Ptr | AnyPointerField, schema: InterfaceSchema): DynamicCapabilityClient {
  if (v instanceof AnyPointerField) return v.readCapability(schema);
  if (v.kind === PtrKind.Null) return new DynamicCapabilityClient(schema, null);
  if (v.kind === PtrKind.Cap && !v.isFarCapability) return readCapabilityWord(v.msg, v.seg, v.word, schema);
  v.msg.recover(NOT_A_CAPABILITY, "capnp/layout.c++:2234");
  return new DynamicCapabilityClient(schema, null, NOT_A_CAPABILITY_HOOK);
}

/** An AnyPointer struct field or list element, followed on the first `resolve`. */
class AnyPointerField {
  readonly parent: Ptr;
  readonly index: number;
  private resolved: Ptr | null = null;

  constructor(parent: Ptr, index: number) {
    this.parent = parent;
    this.index = index;
  }

  resolve(): Ptr {
    this.resolved ??= this.read("any");
    return this.resolved;
  }

  /** The slot read as a struct, list, Text or Data field of that type. */
  readAs(expected: "struct" | "list" | "text" | "data", elementSize?: number): Ptr {
    const parent = this.parent;
    if (parent.kind === PtrKind.List) return parent.listGetPointerElement(this.index, expected, elementSize);
    if (expected === "struct") return parent.readStructPointer(this.index);
    if (expected === "list") return parent.readListPointer(this.index, null, elementSize);
    return parent.getP(this.index, expected);
  }

  /** The slot read as an Interface field. */
  readCapability(schema: InterfaceSchema): DynamicCapabilityClient {
    const parent = this.parent;
    if (parent.kind !== PtrKind.List) return readCapabilityField(parent, this.index, schema);
    const composite = parent.esize === ElemSize.Composite;
    const word = composite ? parent.word + this.index * parent.stepWords + parent.dwords : parent.word + this.index;
    return readCapabilityWord(parent.msg, parent.seg, word, schema);
  }

  private read(expected?: "copy" | "any"): Ptr {
    const parent = this.parent;
    return parent.kind === PtrKind.List
      ? parent.listGetPointerElement(this.index, expected)
      : parent.getP(this.index, expected);
  }

  /** The slot read as C++ `copyPointer` reads it, which checks the nesting limit for a byte list too. */
  forCopy(): Ptr {
    const m = this.parent.msg;
    if (m.onRecoverable === undefined) return this.read();
    // `copyPointer` follows a far pointer once (charging its pad once) before
    // checking the nesting limit on structs and lists, and not on capabilities.
    return withCopyOnly(m, () => recoveringCopyRead(() => this.read("copy")));
  }
}

/**
 * Whether the list `p` is within the nesting limit. An AnyPointer read does
 * not count a byte list against the limit, because it may be read as text or
 * data. Opening it as a list does, as in C++ `readListPointer`.
 */
function listWithinNesting(p: Ptr, line: number): boolean {
  if (p.kind !== PtrKind.List || p.depth < 0 || p.depth < p.msg.depthLimit) return true;
  p.msg.recoverMismatch("DEPTH", nestingLimitMessage(p.msg.depthLimit - p.depth), line);
  return false;
}

/**
 * `p`, the struct or list read from `parent` by a read that began when
 * `recoveries.count` was `before`. A null that the read recovered to, or read
 * from a recovered default, is C++'s default reader and comes back marked.
 */
function recoveredRead(p: Ptr, parent: Ptr, before: number): Ptr {
  if (p.kind !== PtrKind.Null || (recoveries.count === before && !isRecoveredDefault(parent))) return p;
  return markRecoveredDefault(Ptr.nullPtr(p.msg, p.seg, p.word, p.depth));
}

/**
 * The source that C++ `setStruct` or `setList` copies for the reader `p`: a
 * recovered default is an empty struct, or an empty list of the element size
 * `listSize`. Any other reader is `p` itself.
 */
function setSource(p: Ptr, listSize?: ElemSize): Ptr {
  if (p.kind !== PtrKind.Null || !isRecoveredDefault(p)) return p;
  return listSize === undefined
    ? Ptr.struct(p.msg, p.seg, 0, 0, 0)
    : Ptr.list(p.msg, p.seg, 0, listSize, 0, 0, 0, 0);
}

/** The source of a copy of the AnyPointer value `val`. */
function anyPointerCopySource(val: DynamicValueReader): Ptr {
  const v = anyPointerPayload(val);
  if (v instanceof AnyPointerField) return v.forCopy();
  return listWithinNesting(v, 2000) ? v : Ptr.nullPtr(v.msg, v.seg, 0, v.depth);
}

/** Mutable tagged dynamic value handle (models capnp::DynamicValue::Builder). */
export class DynamicValueBuilder {
  readonly type: DynamicValueType;
  private readonly payload: unknown;

  /** @internal */
  constructor(type: DynamicValueType, payload: unknown) {
    this.type = type;
    this.payload = payload;
  }

  getType(): DynamicValueType {
    return this.type;
  }

  asReader(): DynamicValueReader {
    switch (this.type) {
      case DynamicValueType.UNKNOWN:
        return DynamicValueReader.UNKNOWN;
      case DynamicValueType.VOID:
        return DynamicValueReader.VOID;
      case DynamicValueType.BOOL:
        return DynamicValueReader.fromBool(this.payload as boolean);
      case DynamicValueType.INT:
        return DynamicValueReader.fromInt(this.payload as bigint);
      case DynamicValueType.UINT:
        return DynamicValueReader.fromUInt(this.payload as bigint);
      case DynamicValueType.FLOAT:
        return DynamicValueReader.fromFloat(this.payload as number);
      case DynamicValueType.TEXT:
        return DynamicValueReader.fromText(this.payload as string);
      case DynamicValueType.DATA:
        return DynamicValueReader.fromData(this.payload as Uint8Array);
      case DynamicValueType.ENUM:
        return DynamicValueReader.fromEnum(this.payload as DynamicEnum);
      case DynamicValueType.STRUCT:
        return DynamicValueReader.fromStruct(
          (this.payload as DynamicStructBuilder).asReader(),
        );
      case DynamicValueType.LIST:
        return DynamicValueReader.fromList(
          (this.payload as DynamicListBuilder).asReader(),
        );
      case DynamicValueType.CAPABILITY:
        return DynamicValueReader.fromCapability(
          this.payload as DynamicCapabilityClient,
        );
      case DynamicValueType.ANY_POINTER: {
        const bp = this.payload as BuilderPointer;
        const msg = builderMessageView(bp.builder);
        // Resolve the pointer slot at (bp.seg, bp.word)
        const fakeStruct = Ptr.struct(msg, bp.seg, bp.word, 0, 1);
        return DynamicValueReader.fromAnyPointer(fakeStruct.getP(0));
      }
    }
  }

  asBool(): boolean {
    return this.asReader().asBool();
  }
  asInt8(): number {
    return this.asReader().asInt8();
  }
  asInt16(): number {
    return this.asReader().asInt16();
  }
  asInt32(): number {
    return this.asReader().asInt32();
  }
  asInt64(): bigint {
    return this.asReader().asInt64();
  }
  asUInt8(): number {
    return this.asReader().asUInt8();
  }
  asUInt16(): number {
    return this.asReader().asUInt16();
  }
  asUInt32(): number {
    return this.asReader().asUInt32();
  }
  asUInt64(): bigint {
    return this.asReader().asUInt64();
  }
  asFloat32(): number {
    return this.asReader().asFloat32();
  }
  asFloat64(): number {
    return this.asReader().asFloat64();
  }
  asNumber(): number {
    return this.asReader().asNumber();
  }
  asText(): string {
    return this.asReader().asText();
  }
  asData(): Uint8Array {
    return this.asReader().asData();
  }
  asEnum(): DynamicEnum {
    return this.asReader().asEnum();
  }
  asCapability(): DynamicCapabilityClient {
    return this.asReader().asCapability();
  }

  asStruct(): DynamicStructBuilder {
    assertCapnp(
      this.type === DynamicValueType.STRUCT,
      "KIND",
      `expected struct builder, got ${this.type}`,
    );
    return this.payload as DynamicStructBuilder;
  }

  asList(): DynamicListBuilder {
    assertCapnp(
      this.type === DynamicValueType.LIST,
      "KIND",
      `expected list builder, got ${this.type}`,
    );
    return this.payload as DynamicListBuilder;
  }

  asAnyPointer(): BuilderPointer {
    assertCapnp(
      this.type === DynamicValueType.ANY_POINTER,
      "KIND",
      `expected AnyPointer builder, got ${this.type}`,
    );
    return this.payload as BuilderPointer;
  }
}

export namespace DynamicValue {
  export type Reader = DynamicValueReader;
  export type Builder = DynamicValueBuilder;
}

export const DynamicValue = {
  Type: DynamicValueType,
  Reader: DynamicValueReader,
  Builder: DynamicValueBuilder,
  UNKNOWN: DynamicValueReader.UNKNOWN,
  VOID: DynamicValueReader.VOID,
  fromConst: DynamicValueReader.fromConst,
  fromAnnotation: DynamicValueReader.fromAnnotation,
} as const;

export function schemaValueToDynamic(
  sv: SchemaValue,
  type: Type | null,
): DynamicValueReader {
  switch (sv.which) {
    case "void":
      return DynamicValueReader.VOID;
    case "bool":
      return DynamicValueReader.fromBool(sv.value);
    case "int8":
    case "int16":
    case "int32":
    case "int64":
      return DynamicValueReader.fromInt(sv.value);
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64":
      return DynamicValueReader.fromUInt(sv.value);
    case "float32":
      return DynamicValueReader.fromFloat32Bits(sv.rawBits);
    case "float64":
      return DynamicValueReader.fromFloat64Bits(sv.rawBits);
    case "text":
      return DynamicValueReader.fromTextBytes(readPtrAsTextBytes(sv.ptr));
    case "data":
      return DynamicValueReader.fromData(sv.value);
    case "enum":
      if (type && type.isEnum()) {
        return DynamicValueReader.fromEnum(
          new DynamicEnum(type.asEnum(), sv.value),
        );
      }
      return DynamicValueReader.fromUInt(sv.value);
    case "struct":
      if (type && type.isStruct()) {
        return DynamicValueReader.fromStruct(
          new DynamicStructReader(type.asStruct(), sv.ptr),
        );
      }
      return DynamicValueReader.fromAnyPointer(sv.ptr);
    case "list":
      if (type && type.isList()) {
        return DynamicValueReader.fromList(
          new DynamicListReader(type.asList(), sv.ptr),
        );
      }
      return DynamicValueReader.fromAnyPointer(sv.ptr);
    case "interface":
      if (type && type.isInterface()) {
        return DynamicValueReader.fromCapability(
          new DynamicCapabilityClient(type.asInterface(), null),
        );
      }
      return DynamicValueReader.UNKNOWN;
    case "anyPointer":
      if (type) {
        if (type.isStruct()) {
          return DynamicValueReader.fromStruct(
            new DynamicStructReader(type.asStruct(), sv.ptr),
          );
        }
        if (type.isList()) {
          return DynamicValueReader.fromList(
            new DynamicListReader(type.asList(), sv.ptr),
          );
        }
        if (type.isText()) {
          return DynamicValueReader.fromTextBytes(readPtrAsTextBytes(sv.ptr));
        }
        if (type.isData()) {
          return DynamicValueReader.fromData(readPtrAsData(sv.ptr, EMPTY_BYTES));
        }
      }
      return DynamicValueReader.fromAnyPointer(sv.ptr);
  }
}

/**
 * Text bytes before the NUL. With `onRecoverable` set, a missing NUL is
 * reported there and `dflt` is read, as capnp-C++ reads the default.
 */
function readPtrAsTextBytes(p: Ptr, dflt: () => Uint8Array = () => new Uint8Array(0)): Uint8Array {
  if (p.kind === PtrKind.Null) return new Uint8Array(0);
  assertCapnp(
    p.kind === PtrKind.List && p.esize === ElemSize.Byte,
    "KIND",
    "Text pointer is not a byte list",
  );
  const s = p.msg.segs[p.seg]!;
  const start = p.word * WORD_BYTES;
  const last = p.count === 0 ? 0 : s.data[start + p.count - 1]!;
  if (p.count === 0 || last !== 0) {
    p.msg.recoverMismatch("TEXT", textNotNulMessage(p.count, last), p.count === 0 ? 2480 : 2487);
    return dflt();
  }
  return s.data.subarray(start, start + p.count - 1);
}

/**
 * C++ `readCapabilityPointer`. The pointer word is not followed. A word that
 * is not a capability, or a capability that the reader cap table does not
 * hold, throws KIND. With `Message.onRecoverable` set it is reported instead
 * and reads as a broken capability. Without the handler, a message with no
 * cap table returns the index, where C++ throws.
 */
function readCapabilityField(
  ptr: Ptr,
  index: number,
  schema: InterfaceSchema,
): DynamicCapabilityClient {
  if (ptr.kind !== PtrKind.Struct || !(index >= 0 && index < ptr.pwords)) {
    return new DynamicCapabilityClient(schema, null);
  }
  return readCapabilityWord(ptr.msg, ptr.seg, ptr.word + ptr.dwords + index, schema);
}

/** `readCapabilityField` for the pointer word at `seg`/`word`. */
function readCapabilityWord(
  m: Message,
  seg: number,
  word: number,
  schema: InterfaceSchema,
): DynamicCapabilityClient {
  const index = capabilityIndexWord(m, seg, word);
  if (index >= 0) return new DynamicCapabilityClient(schema, index);
  if (index === CAP_WORD_NULL) return new DynamicCapabilityClient(schema, null);
  return new DynamicCapabilityClient(
    schema,
    null,
    index === CAP_WORD_NOT_A_CAPABILITY ? NOT_A_CAPABILITY_HOOK : INVALID_CAPABILITY_HOOK,
  );
}

function readPtrAsData(p: Ptr, dflt: Uint8Array): Uint8Array {
  if (p.kind === PtrKind.Null) return dflt;
  assertCapnp(
    p.kind === PtrKind.List && p.esize === ElemSize.Byte,
    "KIND",
    "Data pointer is not a byte list",
  );
  const s = p.msg.segs[p.seg]!;
  const start = p.word * WORD_BYTES;
  return s.data.subarray(start, start + p.count);
}

function defaultScalarNumber(sv: SchemaValue): number {
  if (
    sv.which === "int8" ||
    sv.which === "int16" ||
    sv.which === "int32" ||
    sv.which === "uint8" ||
    sv.which === "uint16" ||
    sv.which === "uint32" ||
    sv.which === "enum"
  ) {
    return sv.value;
  }
  return 0;
}

function defaultScalarBigInt(sv: SchemaValue): bigint {
  if (sv.which === "int64" || sv.which === "uint64") return sv.value;
  return 0n;
}

function defaultFloat32Bits(sv: SchemaValue): number {
  return sv.which === "float32" ? sv.rawBits : 0;
}

function defaultFloat64Bits(sv: SchemaValue): bigint {
  return sv.which === "float64" ? sv.rawBits : 0n;
}

/** Detached dynamic value within a MessageBuilder arena (models capnp::Orphan<DynamicValue>). */
export class DynamicOrphan {
  readonly type: DynamicValueType;
  readonly orphan: Orphan | null;
  readonly scalarReader: DynamicValueReader | null;
  readonly structSchema: StructSchema | null;
  readonly listSchema: ListSchema | null;
  readonly interfaceSchema: InterfaceSchema | null;
  private consumed = false;

  /** @internal */
  constructor(init: {
    type: DynamicValueType;
    orphan?: Orphan | null;
    scalarReader?: DynamicValueReader | null;
    structSchema?: StructSchema | null;
    listSchema?: ListSchema | null;
    interfaceSchema?: InterfaceSchema | null;
  }) {
    this.type = init.type;
    this.orphan = init.orphan ?? null;
    this.scalarReader = init.scalarReader ?? null;
    this.structSchema = init.structSchema ?? null;
    this.listSchema = init.listSchema ?? null;
    this.interfaceSchema = init.interfaceSchema ?? null;
  }

  get isAlive(): boolean {
    return !this.consumed && (this.orphan === null || this.orphan.isAlive);
  }

  getType(): DynamicValueType {
    return this.type;
  }

  /** @internal */
  markConsumed(): void {
    assertCapnp(!this.consumed, "ARG", "DynamicOrphan already adopted");
    this.consumed = true;
  }

  getReader(): DynamicValueReader {
    if (this.scalarReader) return this.scalarReader;
    if (!this.orphan || this.orphan.isNull || !this.orphan.builder) {
      if (this.structSchema) {
        return DynamicValueReader.fromStruct(
          DynamicStructReader.empty(this.structSchema),
        );
      }
      if (this.listSchema) {
        return DynamicValueReader.fromList(
          DynamicListReader.empty(this.listSchema),
        );
      }
      if (this.type === DynamicValueType.TEXT) return DynamicValueReader.fromText("");
      if (this.type === DynamicValueType.DATA) return DynamicValueReader.fromData(EMPTY_BYTES);
      if (this.type === DynamicValueType.CAPABILITY && this.interfaceSchema) {
        return DynamicValueReader.fromCapability(
          new DynamicCapabilityClient(this.interfaceSchema, null),
        );
      }
      return DynamicValueReader.UNKNOWN;
    }
    const msg = builderMessageView(this.orphan.builder);
    if (this.type === DynamicValueType.STRUCT && this.structSchema) {
      const p = Ptr.struct(
        msg,
        this.orphan.seg,
        this.orphan.word,
        this.orphan.dwords,
        this.orphan.pwords,
      );
      return DynamicValueReader.fromStruct(
        new DynamicStructReader(this.structSchema, p),
      );
    }
    if (this.type === DynamicValueType.LIST && this.listSchema) {
      const p = orphanToListPtr(msg, this.orphan);
      return DynamicValueReader.fromList(
        new DynamicListReader(this.listSchema, p),
      );
    }
    if (this.type === DynamicValueType.TEXT) {
      const p = Ptr.list(
        msg,
        this.orphan.seg,
        this.orphan.word,
        this.orphan.esize,
        this.orphan.count,
        0,
        0,
        0,
      );
      return DynamicValueReader.fromTextBytes(readPtrAsTextBytes(p));
    }
    if (this.type === DynamicValueType.DATA) {
      const p = Ptr.list(
        msg,
        this.orphan.seg,
        this.orphan.word,
        this.orphan.esize,
        this.orphan.count,
        0,
        0,
        0,
      );
      return DynamicValueReader.fromData(readPtrAsData(p, EMPTY_BYTES));
    }
    if (this.type === DynamicValueType.CAPABILITY && this.interfaceSchema) {
      return DynamicValueReader.fromCapability(
        new DynamicCapabilityClient(this.interfaceSchema, this.orphan.count),
      );
    }
    return DynamicValueReader.UNKNOWN;
  }
}

function orphanToListPtr(msg: Message, orphan: Orphan): Ptr {
  if (orphan.esize === ElemSize.Composite) {
    const tag = msg.readWord(orphan.seg, orphan.word);
    const nelem = wpCompositeElementCount(tag);
    const dw = Number((tag >> 32n) & 0xffffn);
    const pw = Number((tag >> 48n) & 0xffffn);
    return Ptr.list(
      msg,
      orphan.seg,
      orphan.word + 1,
      ElemSize.Composite,
      nelem,
      dw,
      pw,
      dw + pw,
    );
  }
  return Ptr.list(
    msg,
    orphan.seg,
    orphan.word,
    orphan.esize,
    orphan.count,
    0,
    0,
    0,
  );
}

/** Read-only view over a struct or group governed by a StructSchema. */
export class DynamicStructReader {
  readonly schema: StructSchema;
  readonly ptr: Ptr;

  constructor(schema: StructSchema, ptr: Ptr) {
    assertCapnp(
      ptr.kind === PtrKind.Struct || ptr.kind === PtrKind.Null,
      "KIND",
      `expected struct or null pointer for ${schema.getShortDisplayName()}`,
    );
    this.schema = schema;
    this.ptr = ptr;
  }

  static empty(schema: StructSchema): DynamicStructReader {
    const msg = emptyMessageView();
    return new DynamicStructReader(schema, Ptr.nullPtr(msg, 0, 0));
  }

  getSchema(): StructSchema {
    return this.schema;
  }

  /** C++ `DynamicStruct::Reader::totalSize()`. See {@link totalSize}. */
  totalSize(): MessageSize {
    return totalSize(this.ptr);
  }

  private resolveField(fieldOrName: StructField | string): StructField {
    if (typeof fieldOrName === "string") {
      return this.schema.getFieldByName(fieldOrName);
    }
    assertCapnp(
      fieldOrName.getContainingStruct() === this.schema,
      "ARG",
      `field '${fieldOrName.name}' does not belong to ${this.schema.getShortDisplayName()}`,
    );
    return fieldOrName;
  }

  which(): StructField | null {
    if (this.schema.discriminantCount === 0) return null;
    const disc = this.ptr.getU16(this.schema.discriminantOffset * 2, 0);
    return this.schema.getFieldByDiscriminant(disc);
  }

  has(fieldOrName: StructField | string, mode: HasMode = HasMode.NON_NULL): boolean {
    const field = this.resolveField(fieldOrName);
    if (field.isUnionMember) {
      const disc = this.ptr.getU16(this.schema.discriminantOffset * 2, 0);
      if (disc !== field.discriminantValue) return false;
    }
    if (field.isGroup()) {
      return true;
    }

    const t = field.getType();
    switch (t.whichCode) {
      case TypeKind.Void:
        return mode === HasMode.NON_NULL;
      case TypeKind.Bool:
        return mode === HasMode.NON_NULL || this.ptr.getBool(field.offset, false);
      case TypeKind.Int8:
      case TypeKind.UInt8:
        return mode === HasMode.NON_NULL || this.ptr.getU8(field.offset, 0) !== 0;
      case TypeKind.Int16:
      case TypeKind.UInt16:
      case TypeKind.Enum:
        return (
          mode === HasMode.NON_NULL ||
          this.ptr.getU16(field.offset * 2, 0) !== 0
        );
      case TypeKind.Int32:
      case TypeKind.UInt32:
      case TypeKind.Float32:
        return (
          mode === HasMode.NON_NULL ||
          this.ptr.getU32(field.offset * 4, 0) !== 0
        );
      case TypeKind.Int64:
      case TypeKind.UInt64:
      case TypeKind.Float64:
        return (
          mode === HasMode.NON_NULL ||
          this.ptr.getU64(field.offset * 8, 0n) !== 0n
        );
      default:
        return !this.ptr.isNullP(field.offset);
    }
  }

  get(fieldOrName: StructField | string): DynamicValueReader {
    const field = this.resolveField(fieldOrName);
    if (field.isUnionMember) {
      const disc = this.ptr.getU16(this.schema.discriminantOffset * 2, 0);
      assertCapnp(
        disc === field.discriminantValue,
        "ARG",
        `union member '${field.name}' is not active on ${this.schema.getShortDisplayName()}`,
      );
    }

    const t = field.getType();
    if (field.isGroup()) {
      return DynamicValueReader.fromStruct(
        new DynamicStructReader(t.asStruct(), this.ptr),
      );
    }

    const dval = field.defaultValue;
    const slotPtr = (
      expected?: "struct" | "text" | "data" | "copy" | "list" | "any",
    ): Ptr => this.ptr.getP(field.offset, expected);
    // C++ ignores a default of the AnyPointer kind for every pointer field.
    const pointerFallback = (kind: "struct" | "list"): Ptr | null =>
      dval.which === kind && !dval.ptr.isNull ? dval.ptr : null;

    switch (t.whichCode) {
      case TypeKind.Void:
        return DynamicValueReader.VOID;
      case TypeKind.Bool:
        return DynamicValueReader.fromBool(
          this.ptr.getBool(
            field.offset,
            dval.which === "bool" ? dval.value : false,
          ),
        );
      case TypeKind.Int8: {
        const u = this.ptr.getU8(
          field.offset,
          defaultScalarNumber(dval) & 0xff,
        );
        return DynamicValueReader.fromInt((u << 24) >> 24);
      }
      case TypeKind.Int16: {
        const u = this.ptr.getU16(
          field.offset * 2,
          defaultScalarNumber(dval) & 0xffff,
        );
        return DynamicValueReader.fromInt((u << 16) >> 16);
      }
      case TypeKind.Int32: {
        const u = this.ptr.getU32(
          field.offset * 4,
          defaultScalarNumber(dval) >>> 0,
        );
        return DynamicValueReader.fromInt(u | 0);
      }
      case TypeKind.Int64: {
        const u = this.ptr.getU64(
          field.offset * 8,
          BigInt.asUintN(64, defaultScalarBigInt(dval)),
        );
        return DynamicValueReader.fromInt(BigInt.asIntN(64, u));
      }
      case TypeKind.UInt8:
        return DynamicValueReader.fromUInt(
          this.ptr.getU8(field.offset, defaultScalarNumber(dval) & 0xff),
        );
      case TypeKind.UInt16:
        return DynamicValueReader.fromUInt(
          this.ptr.getU16(field.offset * 2, defaultScalarNumber(dval) & 0xffff),
        );
      case TypeKind.UInt32:
        return DynamicValueReader.fromUInt(
          this.ptr.getU32(field.offset * 4, defaultScalarNumber(dval) >>> 0),
        );
      case TypeKind.UInt64:
        return DynamicValueReader.fromUInt(
          this.ptr.getU64(field.offset * 8, defaultScalarBigInt(dval)),
        );
      case TypeKind.Float32: {
        const wireBits = this.ptr.getU32(field.offset * 4, 0);
        return DynamicValueReader.fromFloat32Bits(
          (wireBits ^ defaultFloat32Bits(dval)) >>> 0,
        );
      }
      case TypeKind.Float64: {
        const wireBits = this.ptr.getU64(field.offset * 8, 0n);
        return DynamicValueReader.fromFloat64Bits(
          wireBits ^ defaultFloat64Bits(dval),
        );
      }
      case TypeKind.Enum: {
        const ord = this.ptr.getU16(
          field.offset * 2,
          defaultScalarNumber(dval) & 0xffff,
        );
        return DynamicValueReader.fromEnum(new DynamicEnum(t.asEnum(), ord));
      }
      case TypeKind.Text: {
        const p = slotPtr("text");
        const textDefault = (): Uint8Array =>
          dval.which === "text" ? readPtrAsTextBytes(dval.ptr) : new Uint8Array(0);
        if (p.isNull) return DynamicValueReader.fromTextBytes(textDefault());
        return DynamicValueReader.fromTextBytes(readPtrAsTextBytes(p, textDefault));
      }
      case TypeKind.Data: {
        const p = slotPtr("data");
        if (p.isNull) {
          if (dval.which === "data") return DynamicValueReader.fromData(dval.value);
          return DynamicValueReader.fromData(EMPTY_BYTES);
        }
        return DynamicValueReader.fromData(readPtrAsData(p, EMPTY_BYTES));
      }
      case TypeKind.Struct: {
        const before = recoveries.count;
        const p = this.ptr.readStructPointer(field.offset, pointerFallback("struct"));
        return DynamicValueReader.fromStruct(
          new DynamicStructReader(t.asStruct(), recoveredRead(p, this.ptr, before)),
        );
      }
      case TypeKind.List: {
        const before = recoveries.count;
        const p = this.ptr.readListPointer(
          field.offset,
          pointerFallback("list"),
          expectedListSize(t.asList().getElementType().whichCode),
        );
        return DynamicValueReader.fromList(
          new DynamicListReader(t.asList(), recoveredRead(p, this.ptr, before)),
        );
      }
      case TypeKind.Interface:
        return DynamicValueReader.fromCapability(
          readCapabilityField(this.ptr, field.offset, t.asInterface()),
        );
      case TypeKind.AnyPointer:
        // C++ `DynamicStruct::Reader::get` reads the slot and ignores a default.
        return DynamicValueReader.fromAnyPointerField(this.ptr, field.offset);
      default:
        return DynamicValueReader.UNKNOWN;
    }
  }
}

/** Mutable view over a struct or group inside a MessageBuilder. */
export class DynamicStructBuilder {
  readonly schema: StructSchema;
  readonly sb: StructBuilder;

  constructor(schema: StructSchema, sb: StructBuilder) {
    this.schema = schema;
    this.sb = sb;
  }

  getSchema(): StructSchema {
    return this.schema;
  }

  asReader(): DynamicStructReader {
    const msg = builderMessageView(this.sb.builder);
    const p = Ptr.struct(
      msg,
      this.sb.seg,
      this.sb.word,
      this.sb.dwords,
      this.sb.pwords,
    );
    return new DynamicStructReader(this.schema, p);
  }

  /** C++ `DynamicStruct::Builder::totalSize()`. A builder has no nesting limit. */
  totalSize(): MessageSize {
    const msg = builderMessageView(this.sb.builder);
    return totalSize(
      Ptr.struct(msg, this.sb.seg, this.sb.word, this.sb.dwords, this.sb.pwords, -1),
    );
  }

  private resolveField(fieldOrName: StructField | string): StructField {
    if (typeof fieldOrName === "string") {
      return this.schema.getFieldByName(fieldOrName);
    }
    assertCapnp(
      fieldOrName.getContainingStruct() === this.schema,
      "ARG",
      `field '${fieldOrName.name}' does not belong to ${this.schema.getShortDisplayName()}`,
    );
    return fieldOrName;
  }

  private setInUnion(field: StructField): void {
    if (field.isUnionMember) {
      this.sb.setU16(this.schema.discriminantOffset * 2, field.discriminantValue, 0);
    }
  }

  private verifySetInUnion(field: StructField): void {
    if (field.isUnionMember) {
      const msg = builderMessageView(this.sb.builder);
      const p = Ptr.struct(
        msg,
        this.sb.seg,
        this.sb.word,
        this.sb.dwords,
        this.sb.pwords,
      );
      const disc = p.getU16(this.schema.discriminantOffset * 2, 0);
      assertCapnp(
        disc === field.discriminantValue,
        "ARG",
        `union member '${field.name}' is not active on ${this.schema.getShortDisplayName()}`,
      );
    }
  }

  which(): StructField | null {
    return this.asReader().which();
  }

  has(fieldOrName: StructField | string, mode: HasMode = HasMode.NON_NULL): boolean {
    return this.asReader().has(fieldOrName, mode);
  }

  get(fieldOrName: StructField | string): DynamicValueBuilder {
    const field = this.resolveField(fieldOrName);
    this.verifySetInUnion(field);

    const t = field.getType();
    if (field.isGroup()) {
      return new DynamicValueBuilder(
        DynamicValueType.STRUCT,
        new DynamicStructBuilder(t.asStruct(), this.sb),
      );
    }

    if (!t.isPointerType()) {
      const r = this.asReader().get(field);
      switch (r.getType()) {
        case DynamicValueType.VOID:
          return new DynamicValueBuilder(DynamicValueType.VOID, undefined);
        case DynamicValueType.BOOL:
          return new DynamicValueBuilder(DynamicValueType.BOOL, r.asBool());
        case DynamicValueType.INT:
          return new DynamicValueBuilder(DynamicValueType.INT, r.asBigInt());
        case DynamicValueType.UINT:
          return new DynamicValueBuilder(DynamicValueType.UINT, r.asBigInt());
        case DynamicValueType.FLOAT:
          return new DynamicValueBuilder(
            DynamicValueType.FLOAT,
            t.isFloat32() ? r.asFloat32() : r.asFloat64(),
          );
        case DynamicValueType.ENUM:
          return new DynamicValueBuilder(DynamicValueType.ENUM, r.asEnum());
        default:
          return new DynamicValueBuilder(DynamicValueType.UNKNOWN, null);
      }
    }

    const slot = this.sb.slot(field.offset);
    const resolved = this.sb.builder.resolveSlot(slot);
    const dval = field.defaultValue;

    switch (t.whichCode) {
      case TypeKind.Struct: {
        const subSchema = t.asStruct();
        if (resolved.isNull) {
          if (dval.which === "struct" && !dval.ptr.isNull) {
            deepCopyPtrToSlot(this.sb.builder, slot, dval.ptr, 0);
            return this.get(field);
          }
          const childSb = this.sb.initStruct(
            field.offset,
            subSchema.dataWordCount,
            subSchema.pointerCount,
          );
          return new DynamicValueBuilder(
            DynamicValueType.STRUCT,
            new DynamicStructBuilder(subSchema, childSb),
          );
        }
        assertWritableStructKind(resolved);
        if (
          resolved.dwords < subSchema.dataWordCount ||
          resolved.pwords < subSchema.pointerCount
        ) {
          // Upgrade in place. Zero the pointer and far pads first so allocate
          // does not wipe the old body, then copy the bytes that are in range.
          const oldSeg = resolved.seg;
          const oldWord = resolved.word;
          const oldD = resolved.dwords;
          const oldP = resolved.pwords;
          zeroPointerAndFars(this.sb.builder, slot.seg, slot.word);
          const childSb = this.sb.initStruct(
            field.offset,
            Math.max(oldD, subSchema.dataWordCount),
            Math.max(oldP, subSchema.pointerCount),
          );
          const src = this.sb.builder.segBytes(oldSeg);
          const end = (oldWord + oldD + oldP) * WORD_BYTES;
          if (oldWord >= 0 && end <= src.length) {
            if (oldD > 0) {
              childSb.builder.segBytes(childSb.seg).set(
                src.subarray(oldWord * WORD_BYTES, (oldWord + oldD) * WORD_BYTES),
                childSb.word * WORD_BYTES,
              );
            }
            for (let k = 0; k < oldP; k++) {
              childSb.adopt(
                k,
                this.sb.builder.disown(
                  new BuilderPointer(this.sb.builder, oldSeg, oldWord + oldD + k),
                ),
              );
            }
            src.fill(0, oldWord * WORD_BYTES, end);
          }
          return new DynamicValueBuilder(
            DynamicValueType.STRUCT,
            new DynamicStructBuilder(subSchema, childSb),
          );
        }
        return new DynamicValueBuilder(
          DynamicValueType.STRUCT,
          new DynamicStructBuilder(
            subSchema,
            new StructBuilder(
              this.sb.builder,
              resolved.seg,
              resolved.word,
              resolved.dwords,
              resolved.pwords,
            ),
          ),
        );
      }
      case TypeKind.List: {
        const listSchema = t.asList();
        if (resolved.isNull) {
          if (dval.which === "list" && !dval.ptr.isNull) {
            deepCopyPtrToSlot(this.sb.builder, slot, dval.ptr, 0);
            return this.get(field);
          }
          return new DynamicValueBuilder(
            DynamicValueType.LIST,
            DynamicListBuilder.empty(this.sb.builder, listSchema),
          );
        }
        if (listSchema.getElementType().isStruct()) {
          const upgraded = upgradeStructListAtSlot(
            this.sb.builder,
            slot,
            listSchema,
            resolved,
          );
          if (upgraded) {
            return new DynamicValueBuilder(DynamicValueType.LIST, upgraded);
          }
        }
        return new DynamicValueBuilder(
          DynamicValueType.LIST,
          DynamicListBuilder.fromResolvedOrphan(
            this.sb.builder,
            listSchema,
            resolved,
          ),
        );
      }
      case TypeKind.Text:
        return writableBlobValue(
          this.sb.builder,
          slot,
          true,
          dval.which === "text" ? readPtrAsTextBytes(dval.ptr) : EMPTY_BYTES,
          resolved,
        );
      case TypeKind.Data:
        return writableBlobValue(
          this.sb.builder,
          slot,
          false,
          dval.which === "data" ? dval.value : EMPTY_BYTES,
          resolved,
        );
      case TypeKind.Interface:
        return new DynamicValueBuilder(
          DynamicValueType.CAPABILITY,
          this.asReader().get(field).asCapability(),
        );
      case TypeKind.AnyPointer:
        return new DynamicValueBuilder(DynamicValueType.ANY_POINTER, slot);
      default:
        return new DynamicValueBuilder(DynamicValueType.UNKNOWN, null);
    }
  }

  init(fieldOrName: StructField | string, size?: number): DynamicValueBuilder {
    const field = this.resolveField(fieldOrName);
    this.setInUnion(field);
    const t = field.getType();

    if (size === undefined) {
      if (field.isGroup()) {
        this.clear(field);
        return new DynamicValueBuilder(
          DynamicValueType.STRUCT,
          new DynamicStructBuilder(t.asStruct(), this.sb),
        );
      }
      if (t.isStruct()) {
        const subSchema = t.asStruct();
        const childSb = this.sb.initStruct(
          field.offset,
          subSchema.dataWordCount,
          subSchema.pointerCount,
        );
        return new DynamicValueBuilder(
          DynamicValueType.STRUCT,
          new DynamicStructBuilder(subSchema, childSb),
        );
      }
      if (t.isAnyPointer()) {
        const slot = this.sb.slot(field.offset);
        this.sb.clearPointer(field.offset);
        return new DynamicValueBuilder(DynamicValueType.ANY_POINTER, slot);
      }
      throw new CapnpError(
        "ARG",
        `init() without size requires struct, group, or AnyPointer field (got ${t.which})`,
      );
    }

    assertCapnp(
      !field.isGroup() && Number.isInteger(size) && size >= 0,
      "ARG",
      `invalid init size ${size} on '${field.name}'`,
    );
    const slot = this.sb.slot(field.offset);

    if (t.isList()) {
      assertListElementCount(size);
      const lb = DynamicListBuilder.allocateAtSlot(
        this.sb.builder,
        slot,
        t.asList(),
        size,
      );
      return new DynamicValueBuilder(DynamicValueType.LIST, lb);
    }
    if (t.isText()) {
      assertTextBlobSize(size, "integer overflow");
      this.sb.setTextBytes(field.offset, new Uint8Array(size));
      return new DynamicValueBuilder(DynamicValueType.TEXT, "\0".repeat(size));
    }
    if (t.isData()) {
      assertDataBlobSize(size, "integer overflow");
      const bytes = new Uint8Array(size);
      this.sb.setData(field.offset, bytes);
      const resolved = this.sb.builder.resolveSlot(slot);
      const slice = this.sb.builder
        .segBytes(resolved.seg)
        .subarray(resolved.word * WORD_BYTES, resolved.word * WORD_BYTES + size);
      return new DynamicValueBuilder(DynamicValueType.DATA, slice);
    }
    throw new CapnpError(
      "ARG",
      `init() with size requires list, Text, or Data field (got ${t.which})`,
    );
  }

  /** Write text bytes plus a trailing NUL, and select the field's union arm. */
  setTextBytes(fieldOrName: StructField | string, bytes: Uint8Array): void {
    const field = this.resolveField(fieldOrName);
    assertCapnp(field.getType().isText(), "KIND", `expected text field '${field.name}'`);
    this.setInUnion(field);
    this.sb.setTextBytes(field.offset, bytes);
  }

  set(fieldOrName: StructField | string, rawInput: DynamicSetValue): void {
    const field = this.resolveField(fieldOrName);
    this.setInUnion(field);
    const t = field.getType();

    if (field.isGroup()) {
      const src = coerceStructReader(rawInput, t.asStruct());
      const dst = this.init(field).asStruct();
      copyDynamicStructFields(src, dst);
      return;
    }

    if (Array.isArray(rawInput)) {
      assertCapnp(t.isList(), "KIND", `cannot assign array to non-list field '${field.name}'`);
      const lb = this.init(field, rawInput.length).asList();
      for (let i = 0; i < rawInput.length; i++) {
        lb.set(i, rawInput[i]!);
      }
      return;
    }

    const dval = field.defaultValue;
    const val = coerceToDynamicReader(rawInput, t);

    const checkField = (offset: number, size: number, unitBits: number) => {
      assertCapnp(
        structDataFieldInRange(this.sb.dwords * 64, offset, size, unitBits),
        "BOUNDS",
        `struct data section (${this.sb.dwords} words) too small for field '${field.name}'`,
      );
    };
    const checkDataBytes = (byteOffset: number, size: number) => {
      checkField(byteOffset, size, 8);
    };

    switch (t.whichCode) {
      case TypeKind.Void:
        val.asVoid();
        return;
      case TypeKind.Bool:
        checkField(field.offset, 1, 1);
        this.sb.setBool(
          field.offset,
          val.asBool(),
          dval.which === "bool" ? dval.value : false,
        );
        return;
      case TypeKind.Int8:
        checkDataBytes(field.offset, 1);
        this.sb.setU8(
          field.offset,
          val.asInt8() & 0xff,
          defaultScalarNumber(dval) & 0xff,
        );
        return;
      case TypeKind.Int16:
        checkDataBytes(field.offset * 2, 2);
        this.sb.setU16(
          field.offset * 2,
          val.asInt16() & 0xffff,
          defaultScalarNumber(dval) & 0xffff,
        );
        return;
      case TypeKind.Int32:
        checkDataBytes(field.offset * 4, 4);
        this.sb.setU32(
          field.offset * 4,
          val.asInt32() >>> 0,
          defaultScalarNumber(dval) >>> 0,
        );
        return;
      case TypeKind.Int64:
        checkDataBytes(field.offset * 8, 8);
        this.sb.setU64(
          field.offset * 8,
          BigInt.asUintN(64, val.asInt64()),
          BigInt.asUintN(64, defaultScalarBigInt(dval)),
        );
        return;
      case TypeKind.UInt8:
        checkDataBytes(field.offset, 1);
        this.sb.setU8(
          field.offset,
          val.asUInt8(),
          defaultScalarNumber(dval) & 0xff,
        );
        return;
      case TypeKind.UInt16:
        checkDataBytes(field.offset * 2, 2);
        this.sb.setU16(
          field.offset * 2,
          val.asUInt16(),
          defaultScalarNumber(dval) & 0xffff,
        );
        return;
      case TypeKind.UInt32:
        checkDataBytes(field.offset * 4, 4);
        this.sb.setU32(
          field.offset * 4,
          val.asUInt32(),
          defaultScalarNumber(dval) >>> 0,
        );
        return;
      case TypeKind.UInt64:
        checkDataBytes(field.offset * 8, 8);
        this.sb.setU64(
          field.offset * 8,
          val.asUInt64(),
          defaultScalarBigInt(dval),
        );
        return;
      case TypeKind.Float32: {
        checkDataBytes(field.offset * 4, 4);
        const bits = val.asFloat32Bits();
        this.sb.setU32(
          field.offset * 4,
          (bits ^ defaultFloat32Bits(dval)) >>> 0,
          0,
        );
        return;
      }
      case TypeKind.Float64: {
        checkDataBytes(field.offset * 8, 8);
        const bits = val.asFloat64Bits();
        this.sb.setU64(
          field.offset * 8,
          bits ^ defaultFloat64Bits(dval),
          0n,
        );
        return;
      }
      case TypeKind.Enum: {
        checkDataBytes(field.offset * 2, 2);
        const enumSchema = t.asEnum();
        let ord: number;
        if (val.getType() === DynamicValueType.TEXT) {
          ord = enumSchema.getEnumerantByName(val.asText()).getOrdinal();
        } else if (
          val.getType() === DynamicValueType.INT ||
          val.getType() === DynamicValueType.UINT
        ) {
          ord = val.asUInt16();
        } else {
          const ev = val.asEnum();
          assertCapnp(
            ev.getSchema() === enumSchema,
            "KIND",
            `enum schema mismatch on '${field.name}'`,
          );
          ord = ev.getRaw();
        }
        this.sb.setU16(
          field.offset * 2,
          ord,
          defaultScalarNumber(dval) & 0xffff,
        );
        return;
      }
      case TypeKind.Text:
        this.sb.setTextBytes(field.offset, val.asTextBytes());
        return;
      case TypeKind.Data:
        this.sb.setData(field.offset, val.asData());
        return;
      case TypeKind.Struct: {
        const sv = val.asStruct();
        assertCapnp(
          sv.getSchema() === t.asStruct(),
          "KIND",
          `struct schema mismatch on '${field.name}'`,
        );
        this.sb.setP(field.offset, setSource(sv.ptr));
        return;
      }
      case TypeKind.List: {
        const lv = val.asList();
        assertCapnp(
          lv.getSchema() === t.asList(),
          "KIND",
          `list schema mismatch on '${field.name}'`,
        );
        this.sb.setP(field.offset, setSource(lv.ptr, expectedListSize(t.asList().getElementType().whichCode)));
        return;
      }
      case TypeKind.Interface: {
        const cv = val.asCapability();
        assertCapnp(
          cv.getSchema().extends(t.asInterface()),
          "KIND",
          `capability schema mismatch on '${field.name}'`,
        );
        const slot = this.sb.slot(field.offset);
        writeCap(this.sb.builder, slot.seg, slot.word, cv.isNull ? null : cv);
        return;
      }
      case TypeKind.AnyPointer: {
        const slot = this.sb.slot(field.offset);
        writeAnyPointerValue(this.sb, field.offset, slot, val);
        return;
      }
    }
  }

  clear(fieldOrName: StructField | string): void {
    const field = this.resolveField(fieldOrName);
    this.setInUnion(field);
    const t = field.getType();

    if (field.isGroup()) {
      const group = new DynamicStructBuilder(t.asStruct(), this.sb);
      const defaultUnionField = group.schema.getFieldByDiscriminant(0);
      if (defaultUnionField) {
        group.clear(defaultUnionField);
      }
      for (const sf of group.schema.getNonUnionFields()) {
        group.clear(sf);
      }
      return;
    }

    switch (t.whichCode) {
      case TypeKind.Void:
        return;
      case TypeKind.Bool:
        this.sb.setBool(field.offset, false, false);
        return;
      case TypeKind.Int8:
      case TypeKind.UInt8:
        this.sb.setU8(field.offset, 0, 0);
        return;
      case TypeKind.Int16:
      case TypeKind.UInt16:
      case TypeKind.Enum:
        this.sb.setU16(field.offset * 2, 0, 0);
        return;
      case TypeKind.Int32:
      case TypeKind.UInt32:
      case TypeKind.Float32:
        this.sb.setU32(field.offset * 4, 0, 0);
        return;
      case TypeKind.Int64:
      case TypeKind.UInt64:
      case TypeKind.Float64:
        this.sb.setU64(field.offset * 8, 0n, 0n);
        return;
      default: {
        this.sb.clearPointer(field.offset);
        return;
      }
    }
  }

  disown(fieldOrName: StructField | string): DynamicOrphan {
    const field = this.resolveField(fieldOrName);
    this.verifySetInUnion(field);
    const t = field.getType();

    if (field.isGroup()) {
      const groupSchema = t.asStruct();
      const src = new DynamicStructBuilder(groupSchema, this.sb);
      const tempSlot = allocDetachedSlot(this.sb.builder);
      const dstSb = this.sb.builder.initStructAt(
        tempSlot,
        groupSchema.dataWordCount,
        groupSchema.pointerCount,
      );
      const dst = new DynamicStructBuilder(groupSchema, dstSb);
      const active = src.which();
      if (active) {
        dst.adopt(active, src.disown(active));
      }
      const dfltUnion = groupSchema.getFieldByDiscriminant(0);
      if (dfltUnion) src.clear(dfltUnion);
      for (const sf of groupSchema.getNonUnionFields()) {
        if (src.has(sf)) {
          dst.adopt(sf, src.disown(sf));
        }
      }
      return new DynamicOrphan({
        type: DynamicValueType.STRUCT,
        orphan: this.sb.builder.disown(tempSlot),
        structSchema: groupSchema,
      });
    }

    if (!t.isPointerType()) {
      const reader = this.asReader().get(field);
      this.clear(field);
      return new DynamicOrphan({
        type: reader.getType(),
        scalarReader: reader,
      });
    }

    // C++ opens a pointer field for writing before it disowns it, which checks
    // the pointer kind, upgrades an older struct and copies a default.
    this.get(field);
    const rawOrphan = this.sb.disown(field.offset);
    switch (t.whichCode) {
      case TypeKind.Struct:
        return new DynamicOrphan({
          type: DynamicValueType.STRUCT,
          orphan: rawOrphan,
          structSchema: t.asStruct(),
        });
      case TypeKind.List:
        return new DynamicOrphan({
          type: DynamicValueType.LIST,
          orphan: rawOrphan,
          listSchema: t.asList(),
        });
      case TypeKind.Text:
        return new DynamicOrphan({
          type: DynamicValueType.TEXT,
          orphan: rawOrphan,
        });
      case TypeKind.Data:
        return new DynamicOrphan({
          type: DynamicValueType.DATA,
          orphan: rawOrphan,
        });
      case TypeKind.Interface:
        return new DynamicOrphan({
          type: DynamicValueType.CAPABILITY,
          orphan: rawOrphan,
          interfaceSchema: t.asInterface(),
        });
      default:
        return new DynamicOrphan({
          type: DynamicValueType.ANY_POINTER,
          orphan: rawOrphan,
        });
    }
  }

  adopt(fieldOrName: StructField | string, orphan: DynamicOrphan): void {
    const field = this.resolveField(fieldOrName);
    assertCapnp(orphan.isAlive, "ARG", "DynamicOrphan already adopted");
    this.setInUnion(field);
    const t = field.getType();

    if (field.isGroup()) {
      assertCapnp(
        orphan.type === DynamicValueType.STRUCT &&
          orphan.structSchema === t.asStruct(),
        "KIND",
        `orphan type mismatch for group '${field.name}'`,
      );
      const reader = orphan.getReader().asStruct();
      orphan.markConsumed();
      orphan.orphan?.consume();
      const dst = this.init(field).asStruct();
      copyDynamicStructFields(reader, dst);
      return;
    }

    if (!t.isPointerType()) {
      this.set(field, orphan.getReader());
      orphan.markConsumed();
      return;
    }

    switch (t.whichCode) {
      case TypeKind.Text:
        assertCapnp(orphan.type === DynamicValueType.TEXT, "KIND", "expected Text orphan");
        break;
      case TypeKind.Data:
        assertCapnp(orphan.type === DynamicValueType.DATA, "KIND", "expected Data orphan");
        break;
      case TypeKind.Struct:
        assertCapnp(
          orphan.type === DynamicValueType.STRUCT &&
            orphan.structSchema === t.asStruct(),
          "KIND",
          "Struct orphan schema mismatch",
        );
        break;
      case TypeKind.List:
        assertCapnp(
          orphan.type === DynamicValueType.LIST &&
            orphan.listSchema === t.asList(),
          "KIND",
          "List orphan schema mismatch",
        );
        break;
      case TypeKind.Interface:
        assertCapnp(
          orphan.type === DynamicValueType.CAPABILITY &&
            orphan.interfaceSchema !== null &&
            orphan.interfaceSchema.extends(t.asInterface()),
          "KIND",
          "Capability orphan schema mismatch",
        );
        break;
      case TypeKind.AnyPointer:
        assertCapnp(
          orphan.orphan !== null,
          "KIND",
          "AnyPointer cannot adopt scalar orphan",
        );
        break;
    }
    this.sb.adopt(field.offset, orphan.orphan ?? Orphan.null());
    orphan.markConsumed();
  }
}

function allocDetachedSlot(builder: MessageBuilder): BuilderPointer {
  const { seg, word } = builder.allocWords(1);
  return new BuilderPointer(builder, seg, word);
}

function writeAnyPointerValue(
  sb: StructBuilder,
  ptrIndex: number,
  slot: BuilderPointer,
  val: DynamicValueReader,
): void {
  switch (val.getType()) {
    case DynamicValueType.TEXT:
      sb.setTextBytes(ptrIndex, val.asTextBytes());
      return;
    case DynamicValueType.DATA:
      sb.setData(ptrIndex, val.asData());
      return;
    case DynamicValueType.STRUCT:
      deepCopyPtrToSlot(sb.builder, slot, setSource(val.asStruct().ptr), 0);
      return;
    case DynamicValueType.LIST: {
      const lv = val.asList();
      const size = expectedListSize(lv.getSchema().getElementType().whichCode);
      deepCopyPtrToSlot(sb.builder, slot, setSource(lv.ptr, size), 0);
      return;
    }
    case DynamicValueType.ANY_POINTER:
      deepCopyPtrToSlot(sb.builder, slot, anyPointerCopySource(val), 0);
      return;
    case DynamicValueType.CAPABILITY:
      writeCap(sb.builder, slot.seg, slot.word, val.asCapability().isNull ? null : val.asCapability());
      return;
    default:
      throw new CapnpError("KIND", `AnyPointer cannot store ${val.getType()}`);
  }
}

function copyDynamicStructFields(
  src: DynamicStructReader,
  dst: DynamicStructBuilder,
): void {
  const active = src.which();
  if (active && (active.discriminantValue !== 0 || src.has(active))) {
    dst.set(active, src.get(active));
  }
  for (const f of src.getSchema().getNonUnionFields()) {
    if (src.has(f)) {
      dst.set(f, src.get(f));
    }
  }
}

function wireKindOf(resolved: Orphan): number {
  if (resolved.kind === PtrKind.Struct) return WireKind.Struct;
  return resolved.kind === PtrKind.List ? WireKind.List : WireKind.Cap;
}

/** C++ `getWritableStructPointer` refuses an existing pointer that is not a struct. */
function assertWritableStructKind(resolved: Orphan): void {
  if (resolved.kind === PtrKind.Struct) return;
  throw new CapnpError(
    "KIND",
    `expected oldRef->kind() == WirePointer::STRUCT [${wireKindOf(resolved)} == 0]; Schema mismatch: Message contains non-struct pointer where struct pointer was expected.`,
  );
}

/**
 * C++ `getWritableTextPointer` and `getWritableDataPointer`. A null pointer
 * takes a copy of a nonempty default. Any other pointer must be a list of
 * bytes, and Text must end in NUL.
 */
function writableBlobValue(
  builder: MessageBuilder,
  slot: BuilderPointer,
  isText: boolean,
  dflt: Uint8Array,
  resolved: Orphan = builder.resolveSlot(slot),
): DynamicValueBuilder {
  const what = isText ? "Text" : "Data";
  let bytes: Uint8Array = EMPTY_BYTES;
  if (resolved.isNull && dflt.length > 0) {
    if (isText) writeTextBytes(slot, dflt);
    else writeData(slot, dflt);
    resolved = builder.resolveSlot(slot);
  }
  if (!resolved.isNull) {
    if (resolved.kind !== PtrKind.List) {
      throw new CapnpError(
        "KIND",
        `expected ref->kind() == WirePointer::LIST [${wireKindOf(resolved)} == 1]; Schema mismatch: Called get${what}{Field,Element}() but existing pointer is not a list.`,
      );
    }
    if (resolved.esize !== ElemSize.Byte) {
      throw new CapnpError(
        "KIND",
        `expected ref->listRef.elementSize() == ElementSize::BYTE [(can't stringify) == (can't stringify)]; Schema mismatch: Called get${what}{Field,Element}() but existing list pointer is not byte-sized.`,
      );
    }
    const start = resolved.word * WORD_BYTES;
    bytes = builder.segBytes(resolved.seg).subarray(start, start + resolved.count);
    if (isText) {
      if (resolved.count === 0) {
        throw new CapnpError("TEXT", "zero-size blob can't be text (need NUL terminator)");
      }
      const last = bytes[resolved.count - 1]!;
      if (last !== 0) {
        throw new CapnpError(
          "TEXT",
          `expected *(bptr + *size) == '\\0' [${last} == ${String.fromCharCode(0)}]; Text blob missing NUL terminator.`,
        );
      }
      bytes = bytes.subarray(0, resolved.count - 1);
    }
  }
  return isText
    ? new DynamicValueBuilder(DynamicValueType.TEXT, DynamicValueReader.fromTextBytes(bytes).asText())
    : new DynamicValueBuilder(DynamicValueType.DATA, bytes);
}

/** C++ `getWritableListPointer` checks for an existing struct list opened as a list of `kind`. */
function assertWritableStructList(kind: number, dataWords: number, pointerWords: number): void {
  const [bits, pointers] = expectedListShape(kind);
  assertWritableStructListShape(bits, pointers, kind === TypeKind.Bool, dataWords, pointerWords);
}

/** C++ `getWritableListPointer` checks for an existing list of `esize` opened as a list of `kind`. */
function assertWritablePrimitiveList(kind: number, esize: number): void {
  const [bits, pointers] = expectedListShape(kind);
  assertWritablePrimitiveListShape(bits, pointers, kind === TypeKind.Bool, esize);
}

/**
 * Data bits and pointers per element a list reader expects for an element
 * type, the inputs of C++ `readListPointer`'s element size check.
 */
function expectedListShape(kind: number): [bits: number, pointers: number] {
  switch (kind) {
    case TypeKind.Bool:
      return [1, 0];
    case TypeKind.Int8:
    case TypeKind.UInt8:
      return [8, 0];
    case TypeKind.Int16:
    case TypeKind.UInt16:
    case TypeKind.Enum:
      return [16, 0];
    case TypeKind.Int32:
    case TypeKind.UInt32:
    case TypeKind.Float32:
      return [32, 0];
    case TypeKind.Int64:
    case TypeKind.UInt64:
    case TypeKind.Float64:
      return [64, 0];
    case TypeKind.Text:
    case TypeKind.Data:
    case TypeKind.List:
    case TypeKind.Interface:
    case TypeKind.AnyPointer:
      return [0, 1];
    default:
      return [0, 0];
  }
}

/** The `ElemSize` a list reader expects for an element type, as C++ `elementSizeForType`. */
function expectedListSize(kind: number): ElemSize {
  switch (kind) {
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
    default:
      return ElemSize.Composite;
  }
}

/** Read-only view over a list governed by a ListSchema, supporting list evolution. */
export class DynamicListReader implements Iterable<DynamicValueReader> {
  readonly schema: ListSchema;
  readonly ptr: Ptr;

  constructor(schema: ListSchema, ptr: Ptr) {
    assertCapnp(
      ptr.kind === PtrKind.List || ptr.kind === PtrKind.Null,
      "KIND",
      "expected list or null pointer",
    );
    this.schema = schema;
    const [bits, pointers] = expectedListShape(schema.getElementType().whichCode);
    // With onRecoverable set a failure is reported and the list reads as empty.
    this.ptr =
      ptr.kind !== PtrKind.List || (listWithinNesting(ptr, 2277) && ptr.checkListCompat(bits, pointers))
        ? ptr
        : markRecoveredDefault(Ptr.nullPtr(ptr.msg, ptr.seg, 0, ptr.depth));
  }

  static empty(schema: ListSchema): DynamicListReader {
    const msg = emptyMessageView();
    return new DynamicListReader(schema, Ptr.nullPtr(msg, 0, 0));
  }

  getSchema(): ListSchema {
    return this.schema;
  }

  size(): number {
    return this.ptr.kind === PtrKind.List ? this.ptr.count : 0;
  }

  get length(): number {
    return this.size();
  }

  get(index: number): DynamicValueReader {
    const n = this.size();
    assertCapnp(
      Number.isInteger(index) && index >= 0 && index < n,
      "BOUNDS",
      `list index ${index} out of bounds (size ${n})`,
    );

    const elemType = this.schema.getElementType();
    if (elemType.isStruct()) {
      const before = recoveries.count;
      const p = this.ptr.listGetStruct(index);
      return DynamicValueReader.fromStruct(
        new DynamicStructReader(elemType.asStruct(), recoveredRead(p, this.ptr, before)),
      );
    }

    const isComposite = this.ptr.esize === ElemSize.Composite;

    switch (elemType.whichCode) {
      case TypeKind.Void:
        assertCapnp(
          this.ptr.esize !== ElemSize.Bit,
          "KIND",
          "List(Bool) cannot be read as List(Void)",
        );
        return DynamicValueReader.VOID;
      case TypeKind.Bool:
        assertCapnp(
          this.ptr.esize === ElemSize.Bit ||
            this.ptr.esize === ElemSize.Byte ||
            this.ptr.esize === ElemSize.TwoBytes ||
            this.ptr.esize === ElemSize.FourBytes ||
            this.ptr.esize === ElemSize.EightBytes,
          "KIND",
          "expected bit or primitive data list for List(Bool)",
        );
        return DynamicValueReader.fromBool(this.ptr.listGetBool(index));
      case TypeKind.Int8: {
        const u = isComposite
          ? this.ptr.listGetU8(index)
          : this.readPrimBytes(index, 1)[0]!;
        return DynamicValueReader.fromInt((u << 24) >> 24);
      }
      case TypeKind.UInt8: {
        const u = isComposite
          ? this.ptr.listGetU8(index)
          : this.readPrimBytes(index, 1)[0]!;
        return DynamicValueReader.fromUInt(u);
      }
      case TypeKind.Int16: {
        const u = isComposite
          ? this.ptr.listGetU16(index)
          : loadU16(this.readPrimBytes(index, 2), 0);
        return DynamicValueReader.fromInt((u << 16) >> 16);
      }
      case TypeKind.UInt16: {
        const u = isComposite
          ? this.ptr.listGetU16(index)
          : loadU16(this.readPrimBytes(index, 2), 0);
        return DynamicValueReader.fromUInt(u);
      }
      case TypeKind.Enum: {
        const u = isComposite
          ? this.ptr.listGetU16(index)
          : loadU16(this.readPrimBytes(index, 2), 0);
        return DynamicValueReader.fromEnum(
          new DynamicEnum(elemType.asEnum(), u),
        );
      }
      case TypeKind.Int32: {
        const u = isComposite
          ? this.ptr.listGetU32(index)
          : loadU32(this.readPrimBytes(index, 4), 0);
        return DynamicValueReader.fromInt(u | 0);
      }
      case TypeKind.UInt32: {
        const u = isComposite
          ? this.ptr.listGetU32(index)
          : loadU32(this.readPrimBytes(index, 4), 0);
        return DynamicValueReader.fromUInt(u >>> 0);
      }
      case TypeKind.Float32: {
        const bits = isComposite
          ? this.ptr.listGetU32(index)
          : loadU32(this.readPrimBytes(index, 4), 0);
        return DynamicValueReader.fromFloat32Bits(bits >>> 0);
      }
      case TypeKind.Int64: {
        const u = isComposite
          ? this.ptr.listGetU64(index)
          : loadU64(this.readPrimBytes(index, 8), 0);
        return DynamicValueReader.fromInt(BigInt.asIntN(64, u));
      }
      case TypeKind.UInt64: {
        const u = isComposite
          ? this.ptr.listGetU64(index)
          : loadU64(this.readPrimBytes(index, 8), 0);
        return DynamicValueReader.fromUInt(u);
      }
      case TypeKind.Float64: {
        const bits = isComposite
          ? this.ptr.listGetU64(index)
          : loadU64(this.readPrimBytes(index, 8), 0);
        return DynamicValueReader.fromFloat64Bits(bits);
      }
      case TypeKind.Text:
        return DynamicValueReader.fromTextBytes(
          readPtrAsTextBytes(this.ptr.listGetPointerElement(index, "text")),
        );
      case TypeKind.Data: {
        const p = this.ptr.listGetPointerElement(index, "data");
        return DynamicValueReader.fromData(readPtrAsData(p, EMPTY_BYTES));
      }
      case TypeKind.List: {
        const before = recoveries.count;
        const p = this.ptr.listGetPointerElement(index, "list");
        return DynamicValueReader.fromList(
          new DynamicListReader(elemType.asList(), recoveredRead(p, this.ptr, before)),
        );
      }
      case TypeKind.Interface: {
        // The constructor accepts a pointer list or a struct list with a pointer.
        const p = this.ptr;
        const word = isComposite ? p.word + index * p.stepWords + p.dwords : p.word + index;
        return DynamicValueReader.fromCapability(
          readCapabilityWord(p.msg, p.seg, word, elemType.asInterface()),
        );
      }
      case TypeKind.AnyPointer:
        return DynamicValueReader.fromAnyPointerField(this.ptr, index);
      default:
        return DynamicValueReader.UNKNOWN;
    }
  }

  private readPrimBytes(index: number, minBytes: number): Uint8Array {
    let srcBytes = 0;
    switch (this.ptr.esize) {
      case ElemSize.Byte:
        srcBytes = 1;
        break;
      case ElemSize.TwoBytes:
        srcBytes = 2;
        break;
      case ElemSize.FourBytes:
        srcBytes = 4;
        break;
      case ElemSize.EightBytes:
        srcBytes = 8;
        break;
      default:
        throw new CapnpError(
          "SCHEMA",
          `list element size mismatch: wire=${this.ptr.esize} expected>=${minBytes}B`,
        );
    }
    assertCapnp(
      srcBytes >= minBytes,
      "SCHEMA",
      `list element width ${srcBytes}B smaller than requested ${minBytes}B`,
    );
    const s = this.ptr.msg.segs[this.ptr.seg]!;
    const off = this.ptr.word * WORD_BYTES + index * srcBytes;
    return s.data.subarray(off, off + minBytes);
  }

  *[Symbol.iterator](): Iterator<DynamicValueReader> {
    const n = this.size();
    for (let i = 0; i < n; i++) {
      yield this.get(i);
    }
  }

  toArray(): DynamicValueReader[] {
    return [...this];
  }
}

/** Mutable view over a list inside a MessageBuilder. */
export class DynamicListBuilder implements Iterable<DynamicValueBuilder> {
  readonly builder: MessageBuilder;
  readonly schema: ListSchema;
  readonly seg: number;
  /** First element word (for composite: tagWord + 1). */
  readonly word: number;
  readonly esize: number;
  readonly count: number;
  readonly elemDwords: number;
  readonly elemPwords: number;

  private constructor(init: {
    builder: MessageBuilder;
    schema: ListSchema;
    seg: number;
    word: number;
    esize: number;
    count: number;
    elemDwords: number;
    elemPwords: number;
  }) {
    this.builder = init.builder;
    this.schema = init.schema;
    this.seg = init.seg;
    this.word = init.word;
    this.esize = init.esize;
    this.count = init.count;
    this.elemDwords = init.elemDwords;
    this.elemPwords = init.elemPwords;
  }

  static empty(builder: MessageBuilder, schema: ListSchema): DynamicListBuilder {
    return new DynamicListBuilder({
      builder,
      schema,
      seg: 0,
      word: 0,
      esize: schema.wireElementSize(),
      count: 0,
      elemDwords: schema.getElementType().isStruct()
        ? schema.getStructElementType().dataWordCount
        : 0,
      elemPwords: schema.getElementType().isStruct()
        ? schema.getStructElementType().pointerCount
        : 0,
    });
  }

  /** @internal */
  static fromResolvedOrphan(
    builder: MessageBuilder,
    schema: ListSchema,
    orphan: Orphan,
  ): DynamicListBuilder {
    const elementType = schema.getElementType();
    assertWritableListKind(orphan, elementType.isStruct());
    if (orphan.esize === ElemSize.Composite) {
      const tag = builder.loadW(orphan.seg, orphan.word);
      const nelem = wpCompositeElementCount(tag);
      const dw = Number((tag >> 32n) & 0xffffn);
      const pw = Number((tag >> 48n) & 0xffffn);
      if (!elementType.isStruct()) assertWritableStructList(elementType.whichCode, dw, pw);
      return new DynamicListBuilder({
        builder,
        schema,
        seg: orphan.seg,
        word: orphan.word + 1,
        esize: ElemSize.Composite,
        count: nelem,
        elemDwords: dw,
        elemPwords: pw,
      });
    }
    if (!elementType.isStruct()) assertWritablePrimitiveList(elementType.whichCode, orphan.esize);
    return new DynamicListBuilder({
      builder,
      schema,
      seg: orphan.seg,
      word: orphan.word,
      esize: orphan.esize,
      count: orphan.count,
      elemDwords: 0,
      elemPwords: 0,
    });
  }

  /** @internal */
  static allocateCompositeAtSlot(
    builder: MessageBuilder,
    slot: BuilderPointer,
    schema: ListSchema,
    count: number,
    dw: number,
    pw: number,
    cppPlace = false,
    reserved?: ReturnType<MessageBuilder["allocLikeCpp"]>,
  ): DynamicListBuilder {
    const at = allocCompositeAtSlot(builder, slot, count, dw, pw, cppPlace, reserved);
    return new DynamicListBuilder({
      builder,
      schema,
      seg: at.seg,
      word: at.tag + 1,
      esize: ElemSize.Composite,
      count,
      elemDwords: dw,
      elemPwords: pw,
    });
  }

  /** @internal */
  static allocateAtSlot(
    builder: MessageBuilder,
    slot: BuilderPointer,
    schema: ListSchema,
    count: number,
  ): DynamicListBuilder {
    assertListElementCount(count);
    const elemType = schema.getElementType();
    const esize = schema.wireElementSize();

    if (elemType.isStruct()) {
      const st = elemType.asStruct();
      return DynamicListBuilder.allocateCompositeAtSlot(
        builder,
        slot,
        schema,
        count,
        st.dataWordCount,
        st.pointerCount,
      );
    }

    zeroObject(builder, slot.seg, slot.word);
    if (esize === ElemSize.Pointer) {
      let listSeg: number;
      let listWord: number;
      if (count > 0) {
        ({ seg: listSeg, word: listWord } = builder.allocWords(count));
      } else {
        ({ seg: listSeg, word: listWord } = builder.emptyListTarget(slot.seg));
      }
      builder.writeListPtr(
        slot.seg,
        slot.word,
        listSeg,
        listWord,
        ElemSize.Pointer,
        count,
      );
      return new DynamicListBuilder({
        builder,
        schema,
        seg: listSeg,
        word: listWord,
        esize: ElemSize.Pointer,
        count,
        elemDwords: 0,
        elemPwords: 0,
      });
    }

    const stepBits = listStepBits(esize);
    const { nwords } = primitiveBodySize(count, stepBits);
    let startSeg: number;
    let startWord: number;
    if (nwords > 0) {
      ({ seg: startSeg, word: startWord } = builder.allocWords(nwords));
      const d = builder.segBytes(startSeg);
      d.fill(0, startWord * WORD_BYTES, (startWord + nwords) * WORD_BYTES);
    } else {
      ({ seg: startSeg, word: startWord } = builder.emptyListTarget(slot.seg));
    }
    builder.writeListPtr(slot.seg, slot.word, startSeg, startWord, esize, count);
    return new DynamicListBuilder({
      builder,
      schema,
      seg: startSeg,
      word: startWord,
      esize,
      count,
      elemDwords: 0,
      elemPwords: 0,
    });
  }

  getSchema(): ListSchema {
    return this.schema;
  }

  size(): number {
    return this.count;
  }

  get length(): number {
    return this.count;
  }

  asReader(): DynamicListReader {
    if (this.count === 0 && this.seg === 0 && this.word === 0) {
      return DynamicListReader.empty(this.schema);
    }
    const msg = builderMessageView(this.builder);
    const step = this.elemDwords + this.elemPwords;
    const p = Ptr.list(
      msg,
      this.seg,
      this.word,
      this.esize,
      this.count,
      this.elemDwords,
      this.elemPwords,
      step,
    );
    return new DynamicListReader(this.schema, p);
  }

  private checkIndex(index: number): void {
    if (!(Number.isInteger(index) && index >= 0 && index < this.count)) {
      throw new CapnpError("BOUNDS", `list index ${index} out of bounds (size ${this.count})`);
    }
  }

  get(index: number): DynamicValueBuilder {
    this.checkIndex(index);
    const elemType = this.schema.getElementType();

    if (elemType.isStruct()) {
      assertCapnp(
        this.esize === ElemSize.Composite,
        "KIND",
        "cannot mutate upgraded non-composite struct list in place",
      );
      const step = this.elemDwords + this.elemPwords;
      const sb = new StructBuilder(
        this.builder,
        this.seg,
        this.word + index * step,
        this.elemDwords,
        this.elemPwords,
      );
      return new DynamicValueBuilder(
        DynamicValueType.STRUCT,
        new DynamicStructBuilder(elemType.asStruct(), sb),
      );
    }

    if (elemType.isList()) {
      const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
      const resolved = this.builder.resolveSlot(slot);
      const innerSchema = elemType.asList();
      if (resolved.isNull) {
        return new DynamicValueBuilder(
          DynamicValueType.LIST,
          DynamicListBuilder.empty(this.builder, innerSchema),
        );
      }
      // List(List(Struct)) must upgrade an older inner struct list the same
      // way a struct field that is List(Struct) does. Otherwise a write of a
      // field the new schema added fails.
      if (innerSchema.getElementType().isStruct()) {
        const upgraded = upgradeStructListAtSlot(
          this.builder,
          slot,
          innerSchema,
          resolved,
        );
        if (upgraded) {
          return new DynamicValueBuilder(DynamicValueType.LIST, upgraded);
        }
      }
      return new DynamicValueBuilder(
        DynamicValueType.LIST,
        DynamicListBuilder.fromResolvedOrphan(
          this.builder,
          innerSchema,
          resolved,
        ),
      );
    }

    if (elemType.isAnyPointer()) {
      return new DynamicValueBuilder(
        DynamicValueType.ANY_POINTER,
        new BuilderPointer(this.builder, this.seg, this.pointerWord(index)),
      );
    }

    if (elemType.isText() || elemType.isData()) {
      const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
      return writableBlobValue(this.builder, slot, elemType.isText(), EMPTY_BYTES);
    }

    const r = this.asReader().get(index);
    return new DynamicValueBuilder(
      r.getType(),
      r.getType() === DynamicValueType.VOID
        ? undefined
        : r.getType() === DynamicValueType.BOOL
          ? r.asBool()
          : r.getType() === DynamicValueType.INT ||
              r.getType() === DynamicValueType.UINT
            ? r.asBigInt()
            : r.getType() === DynamicValueType.FLOAT
              ? r.asFloat64()
              : r.getType() === DynamicValueType.TEXT
                ? r.asText()
                : r.getType() === DynamicValueType.DATA
                  ? r.asData()
                  : r.getType() === DynamicValueType.ENUM
                    ? r.asEnum()
                    : r.asCapability(),
    );
  }

  init(index: number, subSize: number): DynamicValueBuilder {
    this.checkIndex(index);
    assertCapnp(
      Number.isInteger(subSize) && subSize >= 0,
      "ARG",
      `invalid sub-list size ${subSize}`,
    );
    const elemType = this.schema.getElementType();
    // Composite lists, including ones upgraded from a primitive list, keep
    // the blob in the element's pointer section. pointerWord rejects a
    // data-only element the way C++ ListBuilder does.
    const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));

    if (elemType.isList()) {
      return new DynamicValueBuilder(
        DynamicValueType.LIST,
        DynamicListBuilder.allocateAtSlot(
          this.builder,
          slot,
          elemType.asList(),
          subSize,
        ),
      );
    }
    if (elemType.isData()) {
      assertDataBlobSize(subSize, "integer overflow");
      writeData(slot, new Uint8Array(subSize));
      // C++ Data::Builder is a view of the bytes just allocated in the message.
      const resolved = this.builder.resolveSlot(slot);
      const start = resolved.word * WORD_BYTES;
      const slice = this.builder.segBytes(resolved.seg).subarray(start, start + subSize);
      return new DynamicValueBuilder(DynamicValueType.DATA, slice);
    }
    if (elemType.isText()) {
      assertTextBlobSize(subSize, "integer overflow");
      writeTextBytes(slot, new Uint8Array(subSize));
      return new DynamicValueBuilder(DynamicValueType.TEXT, "\0".repeat(subSize));
    }
    throw new CapnpError(
      "ARG",
      `list init(index, size) requires List, Text, or Data element (got ${elemType.which})`,
    );
  }

  /**
   * Byte offset of a primitive in element `index`. Composite lists store it
   * at the start of that struct's data section. Any other list uses the
   * wire element stride, which may be wider than the schema type.
   */
  private primByte(index: number, width: number): number {
    if (this.esize === ElemSize.Composite) {
      // C++ ListBuilder accepts a primitive on a composite element only when
      // the data section is at least one word (every primitive fits) and
      // rejects a pointer-only element. A primitive list upgraded to a
      // struct keeps that one word; a pointer list upgraded in place does not.
      assertCapnp(
        this.elemDwords * WORD_BYTES >= width,
        "SCHEMA",
        "Schema mismatch: Expected a primitive list, but got a list of pointer-only structs.",
      );
      const step = this.elemDwords + this.elemPwords;
      return (this.word + index * step) * WORD_BYTES;
    }
    const stride = dataListStride(this.esize);
    assertCapnp(
      stride >= width,
      "SCHEMA",
      "Schema mismatch: Message contained list with incompatible element type.",
    );
    return this.word * WORD_BYTES + index * stride;
  }

  /** Word of pointer 0 in element `index`. */
  private pointerWord(index: number): number {
    if (this.esize === ElemSize.Composite) {
      assertCapnp(
        this.elemPwords >= 1,
        "SCHEMA",
        "Schema mismatch: Expected a pointer list, but got a list of data-only structs.",
      );
      const step = this.elemDwords + this.elemPwords;
      return this.word + index * step + this.elemDwords;
    }
    assertCapnp(this.esize === ElemSize.Pointer, "KIND", "expected pointer list");
    return this.word + index;
  }

  setTextBytes(index: number, bytes: Uint8Array): void {
    this.checkIndex(index);
    const elemType = this.schema.getElementType();
    assertCapnp(elemType.isText(), "KIND", "expected a list of text");
    const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
    writeTextBytes(slot, bytes);
  }

  set(index: number, rawInput: DynamicSetValue): void {
    this.checkIndex(index);
    const elemType = this.schema.getElementType();

    if (Array.isArray(rawInput)) {
      assertCapnp(elemType.isList(), "KIND", "cannot assign array to non-list element");
      const sub = this.init(index, rawInput.length).asList();
      for (let i = 0; i < rawInput.length; i++) {
        sub.set(i, rawInput[i]!);
      }
      return;
    }

    if (elemType.isStruct()) {
      const st = elemType.asStruct();
      // C++ getWritableStructListPointer refuses to write a struct into a
      // composite element that is smaller than the schema, including a list
      // upgraded from a primitive (one data word, no pointers).
      if (this.esize === ElemSize.Composite) {
        assertCapnp(
          this.elemDwords >= st.dataWordCount && this.elemPwords >= st.pointerCount,
          "SCHEMA",
          "Schema mismatch: Existing list value is incompatible with expected type.",
        );
      }
      const src = coerceStructReader(rawInput, st);
      const dst = this.get(index).asStruct();
      // Zero existing inline element body and copy active fields
      const step = this.elemDwords + this.elemPwords;
      const elWord = this.word + index * step;
      const segBytes = this.builder.segBytes(this.seg);
      segBytes.fill(0, elWord * WORD_BYTES, (elWord + step) * WORD_BYTES);
      copyDynamicStructFields(src, dst);
      return;
    }

    const val = coerceToDynamicReader(rawInput, elemType);
    const data = this.builder.segBytes(this.seg);

    switch (elemType.whichCode) {
      case TypeKind.Void:
        val.asVoid();
        return;
      case TypeKind.Bool: {
        if (this.esize === ElemSize.Composite) {
          throw new CapnpError(
            "SCHEMA",
            "Schema mismatch: Found struct list where bit list was expected; upgrading boolean lists to structs is no longer supported.",
          );
        }
        if (
          this.esize !== ElemSize.Bit &&
          this.esize !== ElemSize.Byte &&
          this.esize !== ElemSize.TwoBytes &&
          this.esize !== ElemSize.FourBytes &&
          this.esize !== ElemSize.EightBytes
        ) {
          throw new CapnpError(
            "SCHEMA",
            "Schema mismatch: Expected a primitive list where bool elements can be stored.",
          );
        }
        // C++ ListReader::getDataElement<bool> ignores element step and reads
        // packed bits. Writes follow that layout.
        const b = val.asBool();
        const byteIdx = this.word * WORD_BYTES + (index >>> 3);
        const mask = 1 << (index & 7);
        if (b) data[byteIdx] = data[byteIdx]! | mask;
        else data[byteIdx] = data[byteIdx]! & ~mask;
        return;
      }
      case TypeKind.Int8:
        data[this.primByte(index, 1)] = val.asInt8() & 0xff;
        return;
      case TypeKind.UInt8:
        data[this.primByte(index, 1)] = val.asUInt8() & 0xff;
        return;
      case TypeKind.Int16:
        storeU16(data, this.primByte(index, 2), val.asInt16() & 0xffff);
        return;
      case TypeKind.UInt16:
        storeU16(data, this.primByte(index, 2), val.asUInt16());
        return;
      case TypeKind.Enum: {
        const enumSchema = elemType.asEnum();
        let ord: number;
        if (val.getType() === DynamicValueType.TEXT) {
          ord = enumSchema.getEnumerantByName(val.asText()).getOrdinal();
        } else if (
          val.getType() === DynamicValueType.INT ||
          val.getType() === DynamicValueType.UINT
        ) {
          ord = val.asUInt16();
        } else {
          const ev = val.asEnum();
          assertCapnp(ev.getSchema() === enumSchema, "KIND", "enum schema mismatch");
          ord = ev.getRaw();
        }
        storeU16(data, this.primByte(index, 2), ord);
        return;
      }
      case TypeKind.Int32:
        storeU32(data, this.primByte(index, 4), val.asInt32() >>> 0);
        return;
      case TypeKind.UInt32:
        storeU32(data, this.primByte(index, 4), val.asUInt32());
        return;
      case TypeKind.Float32:
        storeU32(data, this.primByte(index, 4), val.asFloat32Bits());
        return;
      case TypeKind.Int64:
        storeU64(data, this.primByte(index, 8), BigInt.asUintN(64, val.asInt64()));
        return;
      case TypeKind.UInt64:
        storeU64(data, this.primByte(index, 8), val.asUInt64());
        return;
      case TypeKind.Float64:
        storeU64(data, this.primByte(index, 8), val.asFloat64Bits());
        return;
      case TypeKind.Text: {
        const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
        writeTextBytes(slot, val.asTextBytes());
        return;
      }
      case TypeKind.Data: {
        const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
        writeData(slot, val.asData());
        return;
      }
      case TypeKind.List: {
        const lv = val.asList();
        assertCapnp(lv.getSchema() === elemType.asList(), "KIND", "list schema mismatch");
        const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
        const size = expectedListSize(elemType.asList().getElementType().whichCode);
        deepCopyPtrToSlot(this.builder, slot, setSource(lv.ptr, size), 0);
        return;
      }
      case TypeKind.Interface: {
        const cv = val.asCapability();
        assertCapnp(
          cv.getSchema().extends(elemType.asInterface()),
          "KIND",
          "capability schema mismatch",
        );
        writeCap(this.builder, this.seg, this.pointerWord(index), cv.isNull ? null : cv);
        return;
      }
      case TypeKind.AnyPointer: {
        const word = this.pointerWord(index);
        const slot = new BuilderPointer(this.builder, this.seg, word);
        const tempSb = new StructBuilder(this.builder, this.seg, word, 0, 1);
        writeAnyPointerValue(tempSb, 0, slot, val);
        return;
      }
    }
  }

  disown(index: number): DynamicOrphan {
    this.checkIndex(index);
    const elemType = this.schema.getElementType();

    if (elemType.isStruct()) {
      const st = elemType.asStruct();
      const src = this.get(index).asStruct();
      const tempSlot = allocDetachedSlot(this.builder);
      const dstSb = this.builder.initStructAt(
        tempSlot,
        st.dataWordCount,
        st.pointerCount,
      );
      const dst = new DynamicStructBuilder(st, dstSb);
      copyDynamicStructFields(src.asReader(), dst);
      const step = this.elemDwords + this.elemPwords;
      const elWord = this.word + index * step;
      this.builder
        .segBytes(this.seg)
        .fill(0, elWord * WORD_BYTES, (elWord + step) * WORD_BYTES);
      return new DynamicOrphan({
        type: DynamicValueType.STRUCT,
        orphan: this.builder.disown(tempSlot),
        structSchema: st,
      });
    }

    if (!elemType.isPointerType()) {
      const r = this.asReader().get(index);
      this.set(index, defaultZeroForType(elemType));
      return new DynamicOrphan({ type: r.getType(), scalarReader: r });
    }

    this.get(index);
    const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
    const rawOrphan = this.builder.disown(slot);
    if (elemType.isList()) {
      return new DynamicOrphan({
        type: DynamicValueType.LIST,
        orphan: rawOrphan,
        listSchema: elemType.asList(),
      });
    }
    if (elemType.isText()) {
      return new DynamicOrphan({ type: DynamicValueType.TEXT, orphan: rawOrphan });
    }
    if (elemType.isData()) {
      return new DynamicOrphan({ type: DynamicValueType.DATA, orphan: rawOrphan });
    }
    if (elemType.isInterface()) {
      return new DynamicOrphan({
        type: DynamicValueType.CAPABILITY,
        orphan: rawOrphan,
        interfaceSchema: elemType.asInterface(),
      });
    }
    return new DynamicOrphan({
      type: DynamicValueType.ANY_POINTER,
      orphan: rawOrphan,
    });
  }

  adopt(index: number, orphan: DynamicOrphan): void {
    this.checkIndex(index);
    assertCapnp(orphan.isAlive, "ARG", "DynamicOrphan already adopted");
    const elemType = this.schema.getElementType();

    if (!elemType.isPointerType()) {
      // C++ `set` reads an enum element with `as<DynamicEnum>()`, which
      // refuses a plain integer.
      assertCapnp(
        !elemType.isEnum() ||
          orphan.type === DynamicValueType.ENUM ||
          orphan.type === DynamicValueType.TEXT,
        "KIND",
        "Value type mismatch.",
      );
      this.set(index, orphan.getReader());
      orphan.markConsumed();
      return;
    }

    switch (elemType.whichCode) {
      case TypeKind.Text:
        assertCapnp(orphan.type === DynamicValueType.TEXT, "KIND", "Value type mismatch.");
        break;
      case TypeKind.Data:
        assertCapnp(orphan.type === DynamicValueType.DATA, "KIND", "Value type mismatch.");
        break;
      case TypeKind.List:
        assertCapnp(
          orphan.type === DynamicValueType.LIST &&
            orphan.listSchema === elemType.asList(),
          "KIND",
          "Value type mismatch.",
        );
        break;
      case TypeKind.Struct: {
        assertCapnp(
          orphan.type === DynamicValueType.STRUCT &&
            orphan.structSchema === elemType.asStruct(),
          "KIND",
          "Value type mismatch.",
        );
        this.set(index, orphan.getReader());
        orphan.orphan?.consume();
        orphan.markConsumed();
        return;
      }
      case TypeKind.Interface:
        assertCapnp(
          orphan.type === DynamicValueType.CAPABILITY &&
            orphan.interfaceSchema !== null &&
            orphan.interfaceSchema.extends(elemType.asInterface()),
          "KIND",
          "Value type mismatch.",
        );
        break;
      case TypeKind.AnyPointer:
        assertCapnp(orphan.orphan !== null, "KIND", "Value type mismatch.");
        break;
    }

    const slot = new BuilderPointer(this.builder, this.seg, this.pointerWord(index));
    this.builder.adopt(slot, orphan.orphan ?? Orphan.null());
    orphan.markConsumed();
  }

  *[Symbol.iterator](): Iterator<DynamicValueBuilder> {
    for (let i = 0; i < this.count; i++) {
      yield this.get(i);
    }
  }
}

function dataListStride(esize: number): number {
  switch (esize) {
    case ElemSize.Byte:
      return 1;
    case ElemSize.TwoBytes:
      return 2;
    case ElemSize.FourBytes:
      return 4;
    case ElemSize.EightBytes:
      return 8;
    default:
      return 0;
  }
}

function defaultZeroForType(t: Type): DynamicValueReader {
  switch (t.whichCode) {
    case TypeKind.Void:
      return DynamicValueReader.VOID;
    case TypeKind.Bool:
      return DynamicValueReader.fromBool(false);
    case TypeKind.Int8:
    case TypeKind.Int16:
    case TypeKind.Int32:
    case TypeKind.Int64:
      return DynamicValueReader.fromInt(0n);
    case TypeKind.UInt8:
    case TypeKind.UInt16:
    case TypeKind.UInt32:
    case TypeKind.UInt64:
      return DynamicValueReader.fromUInt(0n);
    case TypeKind.Float32:
    case TypeKind.Float64:
      return DynamicValueReader.fromFloat(0);
    case TypeKind.Enum:
      return DynamicValueReader.fromEnum(new DynamicEnum(t.asEnum(), 0));
    default:
      return DynamicValueReader.UNKNOWN;
  }
}

function coerceStructReader(
  input: DynamicSetValue,
  expected: StructSchema,
): DynamicStructReader {
  if (input instanceof DynamicStructReader) {
    assertCapnp(input.getSchema() === expected, "KIND", "struct schema mismatch");
    return input;
  }
  if (input instanceof DynamicStructBuilder) {
    assertCapnp(input.getSchema() === expected, "KIND", "struct schema mismatch");
    return input.asReader();
  }
  if (input instanceof DynamicValueReader) {
    const sr = input.asStruct();
    assertCapnp(sr.getSchema() === expected, "KIND", "struct schema mismatch");
    return sr;
  }
  if (input instanceof DynamicValueBuilder) {
    const sr = input.asReader().asStruct();
    assertCapnp(sr.getSchema() === expected, "KIND", "struct schema mismatch");
    return sr;
  }
  throw new CapnpError("KIND", `expected struct ${expected.getShortDisplayName()}`);
}

function coerceToDynamicReader(
  input: DynamicSetValue,
  targetType: Type,
): DynamicValueReader {
  if (input instanceof DynamicValueReader) return input;
  if (input instanceof DynamicValueBuilder) return input.asReader();
  if (input instanceof DynamicStructReader) {
    return DynamicValueReader.fromStruct(input);
  }
  if (input instanceof DynamicStructBuilder) {
    return DynamicValueReader.fromStruct(input.asReader());
  }
  if (input instanceof DynamicListReader) {
    return DynamicValueReader.fromList(input);
  }
  if (input instanceof DynamicListBuilder) {
    return DynamicValueReader.fromList(input.asReader());
  }
  if (input instanceof DynamicEnum) {
    return DynamicValueReader.fromEnum(input);
  }
  if (input instanceof DynamicCapabilityClient) {
    return DynamicValueReader.fromCapability(input);
  }
  if (input instanceof DynamicCapabilityServer) {
    return DynamicValueReader.fromCapability(
      new DynamicCapabilityClient(input.getSchema(), input),
    );
  }
  if (input instanceof Ptr) {
    return DynamicValueReader.fromAnyPointer(input);
  }
  if (input === null || input === undefined) {
    return DynamicValueReader.VOID;
  }
  if (typeof input === "boolean") {
    return DynamicValueReader.fromBool(input);
  }
  if (typeof input === "bigint") {
    return input < 0n
      ? DynamicValueReader.fromInt(input)
      : DynamicValueReader.fromUInt(input);
  }
  if (typeof input === "number") {
    if (targetType.isFloat32() || targetType.isFloat64()) {
      return DynamicValueReader.fromFloat(input);
    }
    if (Number.isFinite(input) && Math.trunc(input) === input) {
      return input < 0
        ? DynamicValueReader.fromInt(BigInt(input))
        : DynamicValueReader.fromUInt(BigInt(input));
    }
    return DynamicValueReader.fromFloat(input);
  }
  if (typeof input === "string") {
    return DynamicValueReader.fromText(input);
  }
  if (input instanceof Uint8Array) {
    return DynamicValueReader.fromData(input);
  }
  throw new CapnpError("ARG", "unsupported dynamic value input");
}

/** Open the root of a Message as a DynamicStructReader. */
export function readDynamicRoot(
  msg: Message,
  schema: StructSchema,
): DynamicStructReader {
  return new DynamicStructReader(schema, msg.root("struct"));
}

/** Allocate and return a root DynamicStructBuilder on a fresh MessageBuilder. */
export function initDynamicRoot(
  builder: MessageBuilder,
  schema: StructSchema,
): DynamicStructBuilder {
  const sb = builder.initRoot(schema.dataWordCount, schema.pointerCount);
  return new DynamicStructBuilder(schema, sb);
}

/** Open the struct list at `slot` for writing, upgrading it as C++ does. */
function upgradeStructListAtSlot(
  builder: MessageBuilder,
  slot: BuilderPointer,
  listSchema: ListSchema,
  resolved: Orphan,
): DynamicListBuilder | null {
  const sub = listSchema.getStructElementType();
  const at = upgradeStructListAt(builder, slot, resolved, sub.dataWordCount, sub.pointerCount);
  if (at === null) return null;
  const words = compositeContentWords(at.count, at.dwords + at.pwords);
  return DynamicListBuilder.fromResolvedOrphan(
    builder,
    listSchema,
    Orphan.list(builder, at.seg, at.tag, ElemSize.Composite, words),
  );
}

/** Deep-copy a DynamicStructReader as the root of a fresh MessageBuilder. */
export function setDynamicRoot(
  builder: MessageBuilder,
  value: DynamicStructReader,
): void {
  const slot = builder.rootSlot();
  if (value.ptr.kind === PtrKind.Null) {
    // C++ `setRoot` copies a null-backed reader as a zero-sized struct.
    builder.initStructAt(slot, 0, 0);
    return;
  }
  deepCopyPtrToSlot(builder, slot, value.ptr, 0);
}

/**
 * Copy an existing struct or message root into a fresh `MessageBuilder`,
 * upgrading its root word counts to at least `schema`'s dimensions.
 */
export function upgradeDynamicRoot(
  builder: MessageBuilder,
  source: Message | DynamicStructReader | Ptr,
  schema: StructSchema,
): DynamicStructBuilder {
  const srcPtr =
    source instanceof Message
      ? source.root()
      : source instanceof DynamicStructReader
        ? source.ptr
        : source;
  if (srcPtr.kind === PtrKind.Null) {
    return initDynamicRoot(builder, schema);
  }
  assertCapnp(
    srcPtr.kind === PtrKind.Struct,
    "KIND",
    `expected struct or null pointer for ${schema.getShortDisplayName()}`,
  );
  const newDw = Math.max(srcPtr.dwords, schema.dataWordCount);
  const newPw = Math.max(srcPtr.pwords, schema.pointerCount);
  const sb = builder.initRoot(newDw, newPw);
  const copyBytes =
    srcPtr.dataBits > 0
      ? Math.min(srcPtr.dwords * WORD_BYTES, (srcPtr.dataBits + 7) >>> 3)
      : srcPtr.dwords * WORD_BYTES;
  if (copyBytes > 0) {
    const srcSeg = srcPtr.msg.segs[srcPtr.seg]!;
    const srcOff = srcPtr.word * WORD_BYTES + (srcPtr.bodyByte || 0);
    builder
      .segBytes(sb.seg)
      .set(srcSeg.data.subarray(srcOff, srcOff + copyBytes), sb.word * WORD_BYTES);
  }
  for (let k = 0; k < srcPtr.pwords; k++) {
    deepCopyPtrToSlot(builder, sb.slot(k), srcPtr.getP(k), 0);
  }
  return new DynamicStructBuilder(schema, sb);
}

/** Allocate a detached struct orphan inside `builder`. */
export function newDynamicStructOrphan(
  builder: MessageBuilder,
  schema: StructSchema,
): { orphan: DynamicOrphan; builder: DynamicStructBuilder } {
  const tempSlot = allocDetachedSlot(builder);
  const sb = builder.initStructAt(
    tempSlot,
    schema.dataWordCount,
    schema.pointerCount,
  );
  const rawOrphan = builder.disown(tempSlot);
  return {
    orphan: new DynamicOrphan({
      type: DynamicValueType.STRUCT,
      orphan: rawOrphan,
      structSchema: schema,
    }),
    builder: new DynamicStructBuilder(schema, sb),
  };
}

/** Allocate a detached list orphan inside `builder`. */
export function newDynamicListOrphan(
  builder: MessageBuilder,
  schema: ListSchema,
  size: number,
): { orphan: DynamicOrphan; builder: DynamicListBuilder } {
  const tempSlot = allocDetachedSlot(builder);
  const lb = DynamicListBuilder.allocateAtSlot(builder, tempSlot, schema, size);
  const rawOrphan = builder.disown(tempSlot);
  return {
    orphan: new DynamicOrphan({
      type: DynamicValueType.LIST,
      orphan: rawOrphan,
      listSchema: schema,
    }),
    builder: lb,
  };
}

export namespace DynamicStruct {
  export type Reader = DynamicStructReader;
  export type Builder = DynamicStructBuilder;
}

export const DynamicStruct = {
  Reader: DynamicStructReader,
  Builder: DynamicStructBuilder,
  fromMessage: readDynamicRoot,
  initRoot: initDynamicRoot,
  setRoot: setDynamicRoot,
  upgradeRoot: upgradeDynamicRoot,
  empty: DynamicStructReader.empty,
} as const;

export namespace DynamicList {
  export type Reader = DynamicListReader;
  export type Builder = DynamicListBuilder;
}

export const DynamicList = {
  Reader: DynamicListReader,
  Builder: DynamicListBuilder,
  empty: DynamicListReader.empty,
} as const;

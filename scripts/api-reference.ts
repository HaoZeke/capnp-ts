/**
 * Write docs/orgmode/reference.org from the public TypeScript entry points.
 *
 *   bun scripts/api-reference.ts --write
 *   bun scripts/api-reference.ts --check
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(repoRoot, "docs/orgmode/reference.org");

const typeFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias;

interface Entry {
  id: string;
  title: string;
  file: string;
  blurb: string;
}

const entries: Entry[] = [
  {
    id: "capnp",
    title: "@haozeke/capnp",
    file: "packages/runtime/src/index.ts",
    blurb: `The wire runtime. Import it from the package root. These subpaths re-export the same modules.

- =packed=
- =canonical=
- =schema=
- =dynamic=
- =text=
- =json=

=@haozeke/capnp/cli= is a separate entry point. =runCli= and =main= are exported from that module.

=Message.fromFlat= copies a stream frame. =Message.viewFlat= borrows the caller buffer. That buffer stays alive for as long as any pointer into the message is used. =getData= returns a view of segment bytes. =getText= returns a string. A =MessageBuilder= owns its arena. These types are handles into that arena.

- =StructBuilder=
- =BuilderPointer=
- =Orphan=

=adopt= accepts an orphan from the same builder. An orphan from another builder throws =CapnpError= with code =ARG=. =dispose= on an orphan that was never adopted zeros the object. After a successful =adopt=, the orphan is consumed.

Scalar =get*= and =set*= take an optional schema default and store =value XOR dflt=. A read past the struct's data section returns that default. Pointer reads past the pointer section return null. =getText= then returns its default string.

Traversal spends words up to =DEFAULT_TRAVERSAL_WORDS= (8 Mi words). Nesting stops at =DEFAULT_DEPTH_LIMIT= (64). The root read starts at depth 0. A far hop stays at the current level. The struct reached after the far pointer costs one level. A struct child uses the next level. A list child uses the next level. Text and Data stay at the caller's level. A word-budget breach gives =TRAVERSAL=. A void list of =DEFAULT_TRAVERSAL_WORDS= elements is that case. A nesting breach gives =DEPTH=. A struct child read at depthLimit 1 is that case. Each limit option, =traversalWords=, =depthLimit=, =maxSegments=, =segmentLimit= and the =maxWords= of =unpack=, takes =Infinity= for no limit, and =undefined= or =null= for the default. A word or segment count is otherwise a whole number from 0 to =Number.MAX_SAFE_INTEGER=. =depthLimit= is a C++ =int=, a whole number from -2147483648 to 2147483647, and a limit of 0 or less fails the first read with the limit as given. Any other value, such as =NaN=, =-Infinity=, a negative count or a fraction, throws =CapnpError= code =ARG= before anything is read. =fromSegments= rejects more than =MAX_SEGMENTS= (512) segments. =fromFlat= applies a segment cap only when =maxSegments= is set. =pack= rejects a length that is not a multiple of 8. =unpack= stops at =MAX_UNPACKED_WORDS=. =unpack= of 512 zero-length segments returns 2056 bytes. The first uint32 of that buffer is 511. The same segment count with a 1-word first segment throws =CapnpError= code =FRAMING=. List allocation rejects a count above =MAX_LIST_ELEMENTS= (2^29 - 1). Text size stops at =MAX_TEXT_BYTES= (2^29 - 2). Data size stops at =MAX_BLOB_BYTES= (2^29 - 1). One builder segment holds at most =MAX_SEGMENT_WORDS= (2^29) words.

Failures throw =CapnpError=. The =code= field is one of these values.

- =ARG=
- =ALLOC=
- =FRAMING=
- =BOUNDS=
- =SEGMENT=
- =KIND=
- =SCHEMA=
- =DEPTH=
- =TRAVERSAL=
- =PACKED=
- =CANONICAL=
- =TEXT=
- =JSON=
- =UNSUPPORTED=`,
  },
  {
    id: "capnp-cli",
    title: "@haozeke/capnp/cli",
    file: "packages/runtime/src/cli.ts",
    blurb: `Programmatic entry for the =capnp-ts= binary. =runCli= and =main= read schema files and byte streams. An input that cannot be the requested format returns status 1. An empty-struct root passed to convert binary:json reports that the bytes are not in binary format and look like flat format. =main= returns that status. =convertStream= throws =ImplausibleInputError= for those bytes. That error is a =CapnpError= with code =ARG=. An empty stream returns status 1. The stderr line is =capnp-ts: Premature EOF=.`,
  },
  {
    id: "capnpc-ts",
    title: "@haozeke/capnpc-ts",
    file: "packages/codegen/src/index.ts",
    blurb: `Schema compiler plugin. =main= reads a framed =CodeGeneratorRequest= from stdin or from a file path and writes one TypeScript module per requested file into the process working directory. =emitFromAst= and =emitSourceString= do the same transform on an AST already in memory. A malformed request throws =CapnpError= from the runtime reader.

=main= accepts =--stdout=, =--help=, =-h=, and =--version=. =capnp compile -ots schema.capnp= runs the plugin. =capnp compile -o- schema.capnp > req.cgr.bin= writes a request you pass as =capnpc-ts req.cgr.bin=.

A generated struct field is a getter and a setter. =examples/pi-admit-harness/gen/addressbook.ts= exports =Person_getName= and =Person_setName=. A list of structs adds a length, an index reader, and an initializer. That file exports =AddressBook_getPeopleLen=, =AddressBook_getPeopleAt=, and =AddressBook_initPeople=. It also exports =Person_getPhonesLen=, =Person_getPhonesAt=, and =Person_initPhones=. A struct exports word-count constants, a data-word count, a pointer count, and a pointer type. That file exports =PERSON_DWORDS=, =PERSON_PWORDS=, =Person_dataWordCount=, =Person_pointerCount=, and =Person_Ptr=. A group with a discriminant exports a which function, a discriminant offset, and a const object of the arm names. That file exports =Person_employment_which=, =Person_employment_discriminantOffset=, and =Person_employment=. An enum is a const object. That file exports =Person_PhoneNumber_Type=. An interface exports a method table, an interface id constant, and a client class. =interop/adder.capnp.ts= exports =Adder_add_Params_getA=, =ADDER_ADD_PARAMS_DWORDS=, =Adder_methods=, =ADDER_INTERFACE_ID=, and class =AdderClient=. Every generated module exports =__capnpcTsMeta=.`,
  },
  {
    id: "capnp-rpc",
    title: "@haozeke/capnp-rpc",
    file: "packages/rpc/src/index.ts",
    blurb: `RPC vat. A =Client= holds one reference. =dup= adds a reference. =release= drops it. Dropping the last reference releases the export. =RpcPromise= is thenable. =release= on the promise sends =Finish= when nothing else still wants the call. =RpcConnection= owns the transport loop. Call =pump= or =pumpOnce= to turn received frames into progress. =MemoryTransportPair= copies each frame at =send=, so the caller may reuse its buffer after =send= returns.

=RpcError= carries a =type= field. The values are below.

- =failed=
- =overloaded=
- =disconnected=
- =unimplemented=

A broken capability rejects calls with the error it was given. The default stream window is 64 KiB. The transport send-buffer size is used when the transport reports one. =AdaptiveStreamWindow= is used only when passed as =streamWindow=. Its ceiling is =MAX_ADAPTIVE_STREAM_WINDOW= (4 MiB).`,
  },
];

const fileOrder = [
  "kinds.ts",
  "endian.ts",
  "pointer.ts",
  "message.ts",
  "list-evolution.ts",
  "list-view.ts",
  "serialize.ts",
  "packed.ts",
  "canonical.ts",
  "size.ts",
  "builder.ts",
  "blob.ts",
  "copy.ts",
  "schema.ts",
  "dynamic.ts",
  "text.ts",
  "json.ts",
  "cli.ts",
  "plugin.ts",
  "cgr-walk.ts",
  "emit.ts",
  "transport.ts",
  "socket.ts",
  "membrane.ts",
  "persistent.ts",
  "flow.ts",
  "restorer.ts",
  "stream.ts",
  "capability.ts",
  "vat.ts",
];

const fileBlurbs: Record<string, string> = {
  "kinds.ts":
    "Wire constants and =CapnpError=. The limit constants in the package introduction are defined here. =assertCapnp= throws when its condition is false.",
  "endian.ts":
    "Little-endian loads and stores. Offsets are byte offsets. =loadU32= of an empty buffer at offset 0 returns 0. =loadU8= of that buffer returns undefined. =loadU32= of a one-byte buffer holding 0x11 at offset 0 returns 17.",
  "pointer.ts":
    "Pure bit operations on one pointer word. They do not read a message and they do not throw.",
  "message.ts":
    "Readers. A =Ptr= is a resolved struct or a list. It can also be a capability or null. Far pointers are resolved before a =Ptr= is returned. The class constructor is private. Build a =Ptr= through =Message= or the static factories.",
  "list-evolution.ts":
    "Free functions that forward to =Ptr= list readers. A bit list read as a struct throws =KIND=. A primitive promotion throws =SCHEMA=. A Bool list read as a wider data list throws =SCHEMA=. A demotion reads the low-order bytes.",
  "list-view.ts":
    "Views over a primitive list that check the list once. =listViewU32(list)= runs the element-size check of =listGetU32= and checks that every element is in the segment. =get(i)= then checks only the index and that the message keeps the same segment buffer. A null pointer gives a view of length 0. An index other than the integers 0 to =length - 1= throws =BOUNDS=. A replaced, detached or shrunk segment throws =SEGMENT=.",
  "serialize.ts":
    "Stream framing. =frameSegments= writes the segment table and bodies. =serializeToFlat= frames an existing =Message=.",
  "packed.ts":
    "Packed codec. =pack= encodes the bytes it is given. =compactFramed: true= copies reachable objects into one segment and then packs that frame. A one-segment frame with a 16000-byte Data field stays 16024 bytes and 1 segment. Cap'n Proto 1.6.1 =capnp convert binary:packed= uses a 1024-word first segment, so that blob spills. The tool writes 16040 bytes and 2 segments. =unpack(pack(x))= keeps the input bytes when that option is omitted. =unpack= decodes words and does not check the frame. =readPackedFrame= and =readPackedMessage= read one packed message the way Cap'n Proto 1.6.1 =PackedMessageReader= does, with its segment count and traversal limits.",
  "canonical.ts":
    "Canonical form is one raw segment that starts at the root pointer, with no segment table. =canonicalize= requires a struct root and throws =KIND= for a list or capability root. =isCanonical= reports whether a message already has that shape. It returns false for an empty message. Without =limits=, or with =null=, =canonicalize= reads with the message's nesting limit and charges the words it reads to the message's traversal budget. With =limits=, it reads with a fresh budget of those limits and leaves the message's budget alone.",
  "size.ts":
    "Message sizes as Cap'n Proto 1.6.1 counts them. =totalSize(ptr)= is C++ =AnyStruct::Reader::totalSize()= for a struct and =AnyList::Reader::totalSize()= for a list. It charges the words it reads to the message's traversal budget and gives the counted words back. =targetSize(message)= is =getRoot<AnyPointer>().targetSize()=, and =targetSize(ptr, i)= reads pointer field =i= of a struct or element =i= of a pointer list. =targetSize= gives nothing back. A struct list counts the size of its elements rather than its claimed word count. Far pointer landing pads are charged and not counted. A non-null pointer past the nesting limit throws =Message is too deeply-nested.=",
  "builder.ts":
    "Builders and orphans. =initRoot= reserves the root pointer and allocates the struct body, writing a far pointer when the body is larger than the root segment. =initList= allocates a composite list and returns the first element. =nextElement= steps by =dwords + pwords=. =toFlat= throws =ARG= for an unreserved root pointer. Data setters write only inside the struct data section. A store past the data section is dropped while it stays inside the live segment, and one past the live segment throws =BOUNDS=.",
  "blob.ts":
    "Text and Data writers for any pointer slot of a builder. =writeText= stores UTF-8 and the NUL, =writeTextBytes= stores the given bytes and the NUL, and =writeData= stores the bytes alone. A slot is a struct pointer field from =StructBuilder.slot= or an element of =StructBuilder.initPointerList= reached with =add(i)=, so a List(Text) is built with one call per element. Writing a slot first zeroes the object it pointed to.",
  "copy.ts":
    "Deep copy into a destination arena. A capability is copied when the source cap table contains it. The destination table assigns the index stored on the wire. A missing cap table entry throws =CapnpError=.",
  "schema.ts":
    "Schema reflection loaded from a =CodeGeneratorRequest= or from a =Node=. =SchemaLoader.fromCgr= parses the frame. A schema that fails validation throws =SCHEMA= and leaves a rejected load unchanged.",
  "dynamic.ts":
    "Dynamic readers and builders. =DynamicStruct.initRoot= allocates a struct and applies schema defaults on read. =get= on an unset union arm throws =CapnpError=. =which= returns the selected field. A default arm such as unemployed is that field. An unknown discriminant returns null.",
  "text.ts":
    `Text codec matching =capnp decode= and =capnp encode=. =encodeText= returns a string, so a Text byte that is not UTF-8 becomes U+FFFD. =encodeTextBytes= keeps those bytes. =decodeText= parses one struct literal into a stream-framed message.

=TextCodec= takes =prettyPrint= and =readCapabilities=.
=decodeText= returns a =Message= whose =depthLimit= is =DEFAULT_DEPTH_LIMIT= (64), so later struct and list reads still stop at 64.
=splitTextMessages= of 200 nested parentheses returns one slice.
On 0.2.5 the text lexer has no nesting limit.
In 0.2.5 =decodeText= does not apply that limit.
=TextCodec.decodeValue= of 64 nested parentheses around the integer 1 returns 1.
65 nested parentheses return 1.
1000 nested parentheses return 1.
On that 0.2.5 tree, the first call in a Bun 1.5.0 process returns 1 for 5000 nested parentheses around the integer 1.
The first call returns 1 for 5503 nested parentheses around the integer 1.
A later call of 5503 nested parentheses raises =RangeError= with message =Maximum call stack size exceeded.=
5504 nested parentheses raise that same =RangeError=.
5505 nested parentheses raise that same =RangeError=.
1000 nested bracket pairs throw =CapnpError= with code =TEXT= and message =0-2000: Type mismatch; expected Int64.=
1000 brackets around the integer 1 throw =0-2001: Type mismatch; expected Int64.=
8000 nested brackets raise the same =RangeError=.
That measurement is the 0.2.5 tree.
From 0.2.6 the text lexer rejects depth past 64.
Parentheses and brackets share 1 counter and stop at 64, as in Cap'n Proto 1.6.1.
64 empty () decode.
A value inside 64 parentheses is a parse error, =64-64: Parse error.=
64 [] into AddressBook fail with =expected expression.isTuple(); Input does not contain a struct.=
1 more parenthesis or bracket is =64-64: Parse error.=`,
  "json.ts":
    `JSON codec matching =capnp/compat/json.h=. =encodeJson= applies =$Json= annotations unless =annotations= is false. =decodeJson= rejects a document whose nesting exceeds =maxNestingDepth=, which defaults to =DEFAULT_DEPTH_LIMIT=. Unknown fields are ignored. =decodeJson= of a KitchenSink object that adds extra and nope to title Note gives the same bytes as title Note alone. =encodeJson= of that message matches =encodeJson= of title Note alone. Setting =rejectUnknownFields= throws =CapnpError= with code =JSON=.

64 nested objects decode through =JsonCodec.decodeRaw=.
65 nested objects throw =CapnpError= with code =DEPTH= and message =expected ++nestingDepth <= maxNestingDepth [65 <= 64]; JSON message nested too deeply.=, the C++ 1.6.1 text.
64 nested arrays decode.
65 nested arrays throw the same error.
The default cap is =DEFAULT_DEPTH_LIMIT=, which is 64.
=decodeJson=, =JsonCodec.decode=, =JsonCodec.decodeStruct=, and =JsonCodec.decodeValue= call =decodeRaw=.
=JsonCodecOptions.maxNestingDepth= and =JsonCodec.setMaxNestingDepth= set the cap. =Infinity= is no limit. A =null= option is the default of 64, and =setMaxNestingDepth(null)= throws. Any other value that is not a whole number from 0 to =Number.MAX_SAFE_INTEGER= throws =CapnpError= with code =ARG= before anything is decoded.
=maxNestingDepth= 3 accepts 3 nested objects and rejects 4.
The accepted text is ={"a":{"b":{"c":1}}}=.
The rejected text is ={"a":{"b":{"c":{"d":1}}}}=.
=encodeJson= accepts =pretty=, =hasMode=, and =annotations=.
=splitJsonMessages= of 200 nested objects returns one slice.`,
  "cli.ts":
    "Command implementation for =encode= and =decode=. Also for =convert= and =eval=.",
  "plugin.ts": "Plugin process entry. =main= returns when the files are written.",
  "cgr-walk.ts":
    "Code-generator request walk. =walkCgr= uses the runtime reader. =summarizeViaHandWalk= is the offset walk used when only a summary is required.",
  "emit.ts":
    "TypeScript module emit. Each list field gets =initX=, =getXBuilder=, =setX= from an array or a reader, =hasX=, =disownX= and =adoptX=, as C++ 1.6.1 generates them.",
  "transport.ts":
    "Frame transport. =send= on =MemoryTransportPair= copies the frame. =receive= returns the next frame. It returns null when none is waiting.",
  "socket.ts":
    "Stream framing for a byte transport. =frameLength= reads the expected size of one stream frame.",
  "membrane.ts":
    "Membranes. =membrane= wraps calls that cross the policy. =reverseMembrane= unwraps them. =RevocablePolicy= rejects later calls after =revoke=.",
  "persistent.ts":
    "Level 2 =Persistent.save=. There is no SturdyRef registry in this package. =ObsoleteSave= and =ObsoleteDelete= are answered unimplemented by the connection.",
  "flow.ts":
    "Stream flow control. =DEFAULT_STREAM_WINDOW= is 65536 bytes.",
  "restorer.ts":
    "Export table and named restore. =ExportMap= tracks capabilities this side has sent.",
  "stream.ts": "Streaming call helper used by =Client.callStreaming=.",
  "capability.ts":
    "Capability handles. =Client.call= builds a parameter struct of one data word and one pointer word unless the caller passes sizes. =LocalClient= runs =RpcServer.dispatch= in-process.",
  "vat.ts":
    "Connections and the level 3 vat. A connection constructed without a =Vat= is two-party. That connection answers =Provide= as unimplemented. It answers =Accept= as unimplemented. =Join= is unimplemented with or without a =Vat=. =bootstrap= returns the peer bootstrap immediately. The answer arrives after =pump=.",
};

function publicName(name: string): string {
  const wellKnown = /^__@([A-Za-z][A-Za-z0-9]*)@\d+$/.exec(name);
  return wellKnown ? `[Symbol.${wellKnown[1]}]` : name;
}

function clean(value: string): string {
  return value.trim();
}

function createProgram(files: string[]): ts.Program {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    esModuleInterop: true,
    typeRoots: [join(repoRoot, "node_modules/@types")],
    lib: ["lib.es2022.d.ts"],
  };
  return ts.createProgram(
    files.map((file) => join(repoRoot, file)),
    options,
  );
}

function moduleSymbol(checker: ts.TypeChecker, sf: ts.SourceFile): ts.Symbol {
  const symbol = checker.getSymbolAtLocation(sf);
  if (symbol) return symbol;
  const tagged = sf as ts.SourceFile & { symbol?: ts.Symbol };
  if (tagged.symbol) return tagged.symbol;
  throw new Error(`no module symbol for ${sf.fileName}`);
}

function modifierFlags(symbol: ts.Symbol): number {
  let flags = ts.getCombinedModifierFlags(symbol);
  for (const decl of symbol.declarations ?? []) {
    if (!ts.canHaveModifiers(decl)) continue;
    for (const mod of ts.getModifiers(decl) ?? []) {
      if (mod.kind === ts.SyntaxKind.PrivateKeyword) flags |= ts.ModifierFlags.Private;
      if (mod.kind === ts.SyntaxKind.ProtectedKeyword) flags |= ts.ModifierFlags.Protected;
      if (mod.kind === ts.SyntaxKind.StaticKeyword) flags |= ts.ModifierFlags.Static;
    }
  }
  return flags;
}

function isVisible(symbol: ts.Symbol): boolean {
  const flags = modifierFlags(symbol);
  if (flags & ts.ModifierFlags.Private) return false;
  if (flags & ts.ModifierFlags.Protected) return false;
  if (symbol.getName().startsWith("#")) return false;
  return true;
}

function inRepo(symbol: ts.Symbol): boolean {
  const decls = symbol.getDeclarations() ?? [];
  return decls.some((decl) => {
    const file = decl.getSourceFile().fileName.replace(/\\/g, "/");
    return file.includes("/packages/") && !file.includes("/node_modules/");
  });
}

function declFile(symbol: ts.Symbol): string {
  const decl = symbol.getDeclarations()?.[0];
  const file = decl ? decl.getSourceFile().fileName.replace(/\\/g, "/") : "";
  return file.slice(file.lastIndexOf("/") + 1);
}

function posOf(symbol: ts.Symbol): number {
  const decl = symbol.getDeclarations()?.[0];
  return decl ? decl.getStart() : 0;
}

function signatureText(
  checker: ts.TypeChecker,
  signature: ts.Signature,
  node: ts.Node,
): string {
  return clean(checker.signatureToString(signature, node, typeFlags));
}

function withName(name: string, prefix: string, signature: string): string {
  if (signature.startsWith("(")) return `${prefix}${name}${signature}`;
  if (signature.startsWith(name)) return `${prefix}${signature}`;
  return `${prefix}${name}: ${signature}`;
}

function typeText(checker: ts.TypeChecker, symbol: ts.Symbol, node: ts.Node): string {
  const type =
    symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface | ts.SymbolFlags.Class)
      ? checker.getDeclaredTypeOfSymbol(symbol)
      : checker.getTypeOfSymbolAtLocation(symbol, node);
  return clean(checker.typeToString(type, node, typeFlags));
}

function block(id: string, name: string, signature: string[]): string[] {
  return [
    `**** ${headline(id, name)}`,
    "#+begin_src text",
    ...signature,
    "#+end_src",
    "",
  ];
}

function memberBlock(id: string, name: string, signature: string[]): string[] {
  return [
    `***** ${headline(id, name)}`,
    "#+begin_src text",
    ...signature,
    "#+end_src",
    "",
  ];
}

function headline(id: string, name: string): string {
  return `${id}.${name}`;
}

interface Item {
  name: string;
  file: string;
  pos: number;
  lines: string[];
}

function memberLines(
  checker: ts.TypeChecker,
  id: string,
  owner: string,
  members: ts.Symbol[],
  staticSide: boolean,
): string[] {
  const lines: string[] = [];
  const sorted = members
    .filter((member) => isVisible(member) && inRepo(member))
    .sort((a, b) => posOf(a) - posOf(b) || a.getName().localeCompare(b.getName()));
  for (const member of sorted) {
    const memberDecl = member.declarations?.[0] ?? member.valueDeclaration;
    if (!memberDecl) continue;
    const memberType = checker.getTypeOfSymbolAtLocation(member, memberDecl);
    const memberCalls = memberType.getCallSignatures();
    const prefix = staticSide || modifierFlags(member) & ts.ModifierFlags.Static ? "static " : "";
    const name = publicName(member.getName());
    const signature =
      memberCalls.length > 0
        ? memberCalls.map((sig) => withName(name, prefix, signatureText(checker, sig, memberDecl)))
        : [
            `${prefix}${name}: ${clean(checker.typeToString(memberType, memberDecl, typeFlags))}`,
          ];
    lines.push(...memberBlock(id, `${owner}.${name}`, signature));
  }
  return lines;
}

function targetSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  let current = symbol;
  const seen = new Set<ts.Symbol>();
  while ((current.flags & ts.SymbolFlags.Alias) !== 0 && !seen.has(current)) {
    seen.add(current);
    const next = checker.getAliasedSymbol(current);
    if (!next || next === current) break;
    current = next;
  }
  return current.declarations?.length ? current : symbol;
}

function formatValue(
  checker: ts.TypeChecker,
  id: string,
  exportedName: string,
  symbol: ts.Symbol,
): string[] {
  symbol = targetSymbol(checker, symbol);
  const node = symbol.declarations?.[0] ?? symbol.valueDeclaration;
  if (!node) return block(id, exportedName, [exportedName]);

  const lines: string[] = [];
  const valueType = checker.getTypeOfSymbolAtLocation(symbol, node);
  const call = valueType.getCallSignatures();

  if (symbol.flags & ts.SymbolFlags.Class) {
    lines.push(...block(id, exportedName, [`class ${exportedName}`]));
    const ctor = valueType.getConstructSignatures().filter((sig) => {
      const declaration = sig.getDeclaration();
      if (!declaration) return true;
      return isVisible(checker.getSymbolAtLocation(declaration) ?? symbol) &&
        (modifierFlagsFromNode(declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0;
    });
    if (ctor.length > 0) {
      lines.push(
        ...memberBlock(
          id,
          `${exportedName}.new`,
          ctor.map((sig) => `new ${exportedName}${signatureText(checker, sig, node).replace(/^[^(]*/, "")}`),
        ),
      );
    }
    lines.push(
      ...memberLines(checker, id, exportedName, checker.getPropertiesOfType(valueType), true),
    );
    lines.push(
      ...memberLines(
        checker,
        id,
        exportedName,
        checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)),
        false,
      ),
    );
  } else if (symbol.flags & ts.SymbolFlags.Interface) {
    lines.push(...block(id, exportedName, [`interface ${exportedName}`]));
    lines.push(
      ...memberLines(
        checker,
        id,
        exportedName,
        checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)),
        false,
      ),
    );
  } else if (symbol.flags & ts.SymbolFlags.TypeAlias) {
    lines.push(...block(id, exportedName, [`type ${exportedName} = ${typeText(checker, symbol, node)}`]));
  } else if (call.length > 0) {
    lines.push(
      ...block(
        id,
        exportedName,
        call.map((sig) => withName(exportedName, "", signatureText(checker, sig, node))),
      ),
    );
  } else {
    lines.push(...block(id, exportedName, [`${exportedName}: ${typeText(checker, symbol, node)}`]));
  }

  if (symbol.flags & ts.SymbolFlags.Module) {
    const nested = checker.getExportsOfModule(symbol);
    for (const child of [...nested].sort((a, b) => a.getName().localeCompare(b.getName()))) {
      lines.push(...formatValue(checker, id, `${exportedName}.${publicName(child.getName())}`, child));
    }
  }
  return lines;
}

function modifierFlagsFromNode(node: ts.Node): number {
  let flags = 0;
  if (!ts.canHaveModifiers(node)) return flags;
  for (const mod of ts.getModifiers(node) ?? []) {
    if (mod.kind === ts.SyntaxKind.PrivateKeyword) flags |= ts.ModifierFlags.Private;
    if (mod.kind === ts.SyntaxKind.ProtectedKeyword) flags |= ts.ModifierFlags.Protected;
  }
  return flags;
}

function requireBuiltPackages(): void {
  const needed = [
    "packages/runtime/dist/index.d.ts",
    "packages/codegen/dist/index.d.ts",
    "packages/rpc/dist/index.d.ts",
  ];
  const missing = needed.filter((rel) => !existsSync(join(repoRoot, rel)));
  if (missing.length > 0) {
    throw new Error(
      `missing ${missing.join(", ")}; run bun run build before bun scripts/api-reference.ts --check`,
    );
  }
}

function renderReference(): { text: string; names: string[] } {
  requireBuiltPackages();
  const program = createProgram(entries.map((entry) => entry.file));
  const checker = program.getTypeChecker();
  const names: string[] = [];
  const body: string[] = [];

  body.push("#+title: API reference");
  body.push("#+options: toc:2 num:nil");
  body.push("");
  body.push("Public entry points of the three packages, plus the =capnp-ts= CLI module.");
  body.push("The Names section lists the calls you start from.");
  body.push("Each later name is an export you can import. Headlines are prefixed with the entry id so anchors stay unique.");
  body.push("Regenerate this page with =bun scripts/api-reference.ts --write= after a public export changes.");
  body.push("=packages/runtime/test/guide.test.ts= fails when an export is missing. It also fails when the page drifts from this script.");
  body.push("");
  body.push("* Names");
  body.push("");
  body.push("You import the wire runtime from =@haozeke/capnp=.");
  body.push("You import the compiler plugin from =@haozeke/capnpc-ts=.");
  body.push("You import the vat from =@haozeke/capnp-rpc=.");
  body.push("You import the =capnp-ts= program from =@haozeke/capnp/cli=.");
  body.push("");
  body.push("| You want | You call |");
  body.push("|-----------+----------|");
  body.push("| Read a stream frame | =Message.fromFlat= or =Message.viewFlat=, then =Message.root= |");
  body.push("| Write a stream frame | =MessageBuilder=, =initRoot=, =StructBuilder=, =toFlat= |");
  body.push("| Attach raw segments | =Message.fromSegments= |");
  body.push("| Schema-backed structs | =SchemaLoader.fromCgr=, =DynamicStruct.initRoot=, =DynamicStruct.fromMessage= |");
  body.push("| Text format | =decodeText=, =encodeText=, =TextCodec= |");
  body.push("| JSON format | =decodeJson=, =encodeJson=, =JsonCodec= |");
  body.push("| Packed bytes | =pack=, =unpack= |");
  body.push("| Canonical bytes | =canonicalize=, =canonicalizeFlat= |");
  body.push("| The size of a message | =totalSize=, =targetSize= |");
  body.push("| One RPC call | =Client.call=, which returns an =RpcPromise= |");
  body.push("| A connection | =RpcConnection=, =pump=, =pumpOnce=, =bootstrap= |");
  body.push("| In-memory frames | =MemoryTransportPair= |");
  body.push("| The compiler plugin | =main= from =@haozeke/capnpc-ts= |");
  body.push("| The =capnp-ts= program | =runCli= or =main= from =@haozeke/capnp/cli= |");
  body.push("");
  body.push("=FlatOptions.depthLimit= and =JsonCodecOptions.maxNestingDepth= both default to =DEFAULT_DEPTH_LIMIT=, which is 64.");
  body.push("The wire counter is described under =@haozeke/capnp=.");
  body.push("The JSON counter and the text parser are described under =json.ts= and =text.ts=.");
  body.push("64 nested JSON objects decode.");
  body.push("65 nested JSON objects throw =CapnpError= with code =DEPTH=.");
  body.push("On 0.2.5, 64 nested parentheses in =TextCodec.decodeValue= return the integer inside them.");
  body.push("On 0.2.5, 65 nested parentheses in =TextCodec.decodeValue= return the integer inside them.");
  body.push("=decodeText= on 0.2.5 does not apply that limit.");
  body.push("From 0.2.6 the text lexer rejects depth past 64.");
  body.push("The 0.2.6 text lexer cases are on the [[file:usage.org][Usage]] page.");
  body.push("");

  for (const entry of entries) {
    const sf = program.getSourceFile(join(repoRoot, entry.file));
    if (!sf) throw new Error(`missing ${entry.file}`);
    const exported = checker.getExportsOfModule(moduleSymbol(checker, sf));
    const items: Item[] = [];
    for (const symbol of exported) {
      const name = symbol.getName();
      if (!name || name.startsWith("__")) continue;
      names.push(`${entry.id}:${name}`);
      const resolved = targetSymbol(checker, symbol);
      const file = declFile(resolved);
      items.push({
        name,
        file,
        pos: posOf(symbol.declarations?.[0] ? symbol : resolved),
        lines: formatValue(checker, entry.id, name, symbol),
      });
    }
    items.sort((a, b) => {
      const fa = fileOrder.indexOf(a.file);
      const fb = fileOrder.indexOf(b.file);
      const fileDelta = (fa === -1 ? 999 : fa) - (fb === -1 ? 999 : fb);
      if (fileDelta !== 0) return fileDelta;
      return a.pos - b.pos || a.name.localeCompare(b.name);
    });

    body.push(`* ${entry.title}`);
    body.push("");
    for (const paragraph of entry.blurb.split("\n\n")) {
      body.push(paragraph);
      body.push("");
    }

    let current = "";
    for (const item of items) {
      if (item.file !== current) {
        current = item.file;
        body.push(`** ${entry.id} ${current}`);
        body.push("");
        const note = fileBlurbs[current];
        if (note) {
          body.push(note);
          body.push("");
        }
      }
      body.push(...item.lines);
    }
  }

  const text = body.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  if (text.includes("/agent/") || text.includes("/home/") || text.includes("node_modules")) {
    throw new Error("reference contains a local path");
  }
  if (text.includes("__@")) {
    throw new Error("reference contains a TypeScript internal __@ name");
  }
  return { text, names: [...new Set(names)].sort() };
}

function main(): void {
  const mode = process.argv[2] ?? "--check";
  const { text, names } = renderReference();
  for (const name of names) {
    const bare = name.slice(name.indexOf(":") + 1);
    const id = name.slice(0, name.indexOf(":"));
    const needle = `**** ${id}.${bare}`;
    if (!text.includes(needle)) {
      throw new Error(`missing headline for ${name}`);
    }
  }
  if (mode === "--write") {
    writeFileSync(outPath, text);
    console.log(`wrote ${names.length} exports`);
    return;
  }
  if (mode === "--check") {
    const current = readFileSync(outPath, "utf8");
    if (current !== text) {
      throw new Error("docs/orgmode/reference.org is stale; run bun scripts/api-reference.ts --write");
    }
    console.log(`ok ${names.length} exports`);
    return;
  }
  throw new Error(`unknown mode ${mode}`);
}

if (import.meta.main) main();

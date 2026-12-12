import {
  MessageBuilder,
  canonicalizeFlat,
  isCanonical,
  messageFromRawSegment,
  pack,
  unpack,
} from "@haozeke/capnp";

const builder = new MessageBuilder();
builder.initRoot(1, 0).setU32(0, 42);
const flat = builder.toFlat();
const packed = pack(flat);
const back = unpack(packed);
if (back.length !== flat.length) throw new Error("unpacked length");
for (let i = 0; i < flat.length; i++) {
  if (back[i] !== flat[i]) throw new Error("unpacked bytes");
}
const canonical = canonicalizeFlat(flat);
const canon = messageFromRawSegment(canonical);
if (!isCanonical(canon)) throw new Error("canonical check");
if (canon.root().getU32(0) !== 42) throw new Error("canonical value");
console.log(`${flat.length} ${packed.length} ${canonical.length}`);

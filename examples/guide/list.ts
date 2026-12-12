import { ElemSize, Message, MessageBuilder, StructBuilder, storeU32 } from "@haozeke/capnp";

const builder = new MessageBuilder();
const book = builder.initRoot(0, 2);
const first = book.initList(0, 2, 1, 1);
first.setU32(0, 1);
first.setText(0, "one");
const second = first.nextElement();
second.setU32(0, 2);
second.setText(0, "two");

const nums = book.initPrimList(1, ElemSize.FourBytes, 3, 4);
const raw = builder.segmentData(nums.seg);
storeU32(raw, nums.word * 8, 10);
storeU32(raw, nums.word * 8 + 4, 20);
storeU32(raw, nums.word * 8 + 8, 30);

const labels = new MessageBuilder();
const holder = labels.initRoot(0, 1);
const slots = holder.initPointerList(0, 2);
new StructBuilder(labels, slots.seg, slots.word, 0, 1).setText(0, "alpha");
new StructBuilder(labels, slots.seg, slots.word + 1, 0, 1).setText(0, "beta");

const people = Message.fromFlat(builder.toFlat()).root().getP(0);
const prim = Message.fromFlat(builder.toFlat()).root().getP(1);
const texts = Message.fromFlat(labels.toFlat()).root().getP(0);
if (people.listLen() !== 2 || people.listGetP(1).getU32(0) !== 2) {
  throw new Error("composite list");
}
if (people.listGetP(0).getText(0) !== "one") throw new Error("composite text");
if (prim.listGetU32(0) !== 10 || prim.listGetU32(2) !== 30) throw new Error("primitive list");
if (texts.listGetText(0) !== "alpha" || texts.listGetText(1) !== "beta") {
  throw new Error("pointer list");
}
console.log(`${people.listLen()} ${prim.listGetU32(1)} ${texts.listGetText(0)}`);

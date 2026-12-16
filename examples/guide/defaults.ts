import { Message, MessageBuilder } from "@haozeke/capnp";

const builder = new MessageBuilder();
const root = builder.initRoot(1, 0);
root.setU32(0, 7, 3);
const read = Message.fromFlat(builder.toFlat()).root();
if (read.getU32(0, 3) !== 7) throw new Error("schema default xor");

const empty = new MessageBuilder();
empty.initRoot(0, 0);
const past = Message.fromFlat(empty.toFlat()).root();
if (past.getU32(0, 9) !== 9) throw new Error("past-end default");
console.log(`${read.getU32(0, 3)} ${past.getU32(0, 9)}`);

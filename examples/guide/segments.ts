import { Message, MessageBuilder } from "@haozeke/capnp";

const builder = new MessageBuilder({ firstWords: 1 });
const root = builder.initRoot(0, 1);
root.setText(0, "across");
if (builder.segmentCount < 2) throw new Error("builder stayed in one segment");

const message = Message.fromFlat(builder.toFlat());
if (message.segmentCount < 2) throw new Error("frame stayed in one segment");
if (message.root().getText(0) !== "across") throw new Error("far read failed");
console.log(`${message.segmentCount} ${message.root().getText(0)}`);

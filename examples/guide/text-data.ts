import { Message, MessageBuilder } from "@haozeke/capnp";

const builder = new MessageBuilder();
const root = builder.initRoot(0, 2);
root.setText(0, "plain");
root.setData(1, Uint8Array.of(0xca, 0xfe));

const again = Message.fromFlat(builder.toFlat()).root();
const text = again.getText(0);
const data = again.getData(1);
if (text !== "plain" || data[0] !== 0xca || data[1] !== 0xfe) {
  throw new Error("blob round trip failed");
}
console.log(`${text} ${data.length}`);

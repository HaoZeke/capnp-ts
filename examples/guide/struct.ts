import { Message, MessageBuilder } from "@haozeke/capnp";

const builder = new MessageBuilder();
const person = builder.initRoot(1, 2);
person.setU32(0, 123);
person.setText(0, "Alice");
person.setText(1, "alice@example.com");

const root = Message.fromFlat(builder.toFlat()).root();
const id = root.getU32(0);
const name = root.getText(0);
const email = root.getText(1);
if (id !== 123 || name !== "Alice" || email !== "alice@example.com") {
  throw new Error("struct round trip failed");
}
console.log(`${id} ${name} ${email}`);

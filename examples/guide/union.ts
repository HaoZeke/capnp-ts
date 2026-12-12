import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Message } from "@haozeke/capnp";

const binPath = fileURLToPath(
  new URL("../../packages/runtime/test/golden/addressbook.bin", import.meta.url),
);
const message = Message.fromFlat(new Uint8Array(readFileSync(binPath)));
const alice = message.root().getP(0).listGetP(0);
if (alice.getU16(4) !== 2) throw new Error("employment discriminant");
if (alice.getText(3) !== "MIT") throw new Error("school");
console.log(`${alice.getU16(4)} ${alice.getText(3)}`);

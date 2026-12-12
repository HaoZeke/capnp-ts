import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DynamicStruct,
  HasMode,
  MessageBuilder,
  SchemaLoader,
  decodeText,
  encodeJson,
  encodeText,
} from "@haozeke/capnp";

const cgrPath = fileURLToPath(
  new URL("../../packages/runtime/test/golden/dynamic-kitchen.cgr.bin", import.meta.url),
);
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(cgrPath)));
const schema = loader.resolveStruct("KitchenSink");
const builder = new MessageBuilder();
const sink = DynamicStruct.initRoot(builder, schema);

if (sink.asReader().get("title").asText() !== "untitled") throw new Error("default");
if (sink.asReader().has("flagDefaultTrue", HasMode.NON_DEFAULT)) {
  throw new Error("explicit default still counts as default");
}
if (sink.get("meta").asStruct().get("author").asText() !== "anon") throw new Error("group");

sink.set("title", "Note");
sink.set("note", "hello");
if (sink.which()?.name !== "note") throw new Error("union arm");

const text = encodeText(sink, { pretty: false });
const again = DynamicStruct.fromMessage(decodeText(text, schema), schema);
if (again.get("title").asText() !== "Note") throw new Error("text codec");
if (again.get("note").asText() !== "hello") throw new Error("text union");
const json = encodeJson(sink);
if (!json.includes("Note")) throw new Error("json codec");
console.log(`${again.get("title").asText()} ${again.which()?.name}`);

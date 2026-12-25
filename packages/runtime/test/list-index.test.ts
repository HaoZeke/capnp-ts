/** An index with a fraction, such as the middle of a binary search, stands for the element that it is in. */
import { expect, test } from "bun:test";
import { ElemSize, Message, MessageBuilder, StructBuilder } from "../src/index.ts";

test("the fraction of a list index is dropped", () => {
  const b = new MessageBuilder();
  const fields = b.initRoot(0, 4);
  fields.initPrimList(0, ElemSize.FourBytes, 2, 4, new Uint8Array([11, 0, 0, 0, 22, 0, 0, 0]));
  fields.initPrimList(1, ElemSize.Bit, 2, 0, new Uint8Array([0b10]));
  const slots = fields.initPointerList(2, 2);
  new StructBuilder(b, slots.seg, slots.word, 0, 2).setText(1, "second");
  const last = fields.initCompositeList(3, 2, 1, 1).nextElement();
  last.setU32(0, 44);
  last.setText(0, "fourth");

  const root = Message.fromFlat(b.toFlat()).root();
  const numbers = root.getP(0);
  expect(numbers.listGetU32(1.5)).toBe(22);
  expect(numbers.listGetU8(1.5)).toBe(22);
  expect(numbers.listGetStruct(1.5).getU32(0)).toBe(22);
  expect(root.getP(1).listGetBool(1.5)).toBe(true);

  const texts = root.getP(2);
  expect(texts.listGetText(1.5)).toBe("second");
  expect(texts.listGetP(1.5).asText()).toBe("second");
  expect(texts.listGetStruct(1.5).getText(0)).toBe("second");

  const structs = root.getP(3);
  expect(structs.listGetU32(1.5)).toBe(44);
  expect(structs.listGetText(1.5)).toBe("fourth");
  expect(structs.listGetP(1.5).getText(0)).toBe("fourth");
  expect(structs.listGetStruct(1.5).getU32(0)).toBe(44);
});

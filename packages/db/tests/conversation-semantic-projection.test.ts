import { countTokensForModel, type TokenCountOptions } from "@koed-labs/core";
import { expect, it } from "vitest";
import { createProjectionTokenCounter } from "../src/conversation-semantic-projection.js";

it("keeps exact text, model and encoding semantics across repeated Projection counts", () => {
  const count = createProjectionTokenCounter();
  const options: TokenCountOptions[] = [
    { model: "gpt-4" },
    { model: "gpt-4o" },
    { model: "gpt-4", encoding: "o200k_base" },
    {},
    { model: "gpt-4" }
  ];
  for (const input of options) {
    for (const text of ["example", " example", "example\n", "example"]) {
      expect(count(text, input)).toEqual(countTokensForModel(text, input));
    }
  }
});

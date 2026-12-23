import {
  DEFAULT_CODEX_TOKEN_MODEL,
  countTokensForModel,
  type TokenCountOptions
} from "@koed-labs/core";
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

it("reuses counts across display and semantic defaults while retaining each model", () => {
  const count = createProjectionTokenCounter();
  const text = "A historical prompt";
  const display = count(text);
  expect(count(text, { model: DEFAULT_CODEX_TOKEN_MODEL })).toBe(display);
  const other = count(text, { model: "gpt-4" });
  expect(other).toEqual(countTokensForModel(text, { model: "gpt-4" }));
  expect(count(text)).toBe(display);
  expect(count(text, { model: " GPT-4 " })).toBe(other);
  expect(count(text, { model: "gpt-4", encoding: "o200k_base" })).not.toBe(
    other
  );
  expect(createProjectionTokenCounter()(text)).not.toBe(display);
});

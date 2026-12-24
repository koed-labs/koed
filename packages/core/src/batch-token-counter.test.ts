import { Tiktoken } from "js-tiktoken/lite";
import { afterEach, expect, it, vi } from "vitest";
import { countTokensForModel, createBatchTokenCounter } from "./index.js";

// Each space-prefixed lowercase word is one regex piece.
const distinct = (prefix: string, length: number, start = 0) =>
  Array.from({ length }, (_, index) => {
    const i = start + index;
    return (
      " " +
      prefix +
      String.fromCharCode(
        97 + Math.floor(i / 17576),
        97 + (Math.floor(i / 676) % 26),
        97 + (Math.floor(i / 26) % 26),
        97 + (i % 26)
      )
    );
  }).join("");

afterEach(() => {
  vi.restoreAllMocks();
});

it("starts the warm sample fresh after a high-diversity cold input", () => {
  const count = createBatchTokenCounter();
  count(distinct("cold", 200));
  // 601 distinct pieces qualify, but 96 extra cold pieces would disable reuse.
  count(distinct("warm", 600) + " repeated".repeat(1448));
  const text = " repeated".repeat(400);
  const expected = countTokensForModel(text);
  const encode = vi.spyOn(Tiktoken.prototype, "encode");
  expect(count(text)).toEqual(expected);
  expect(encode.mock.calls.map(([piece]) => piece)).toEqual([" repeated"]);
});

it("keeps reusing cached prefixes without retaining misses beyond capacity", () => {
  countTokensForModel("warm");
  const count = createBatchTokenCounter();
  count(" repeat".repeat(2048));
  // Fill 20,000 slots with fewer than one third misses per 256-piece window.
  for (let i = 0; i < 320; i++) {
    count(" repeat".repeat(192) + distinct("a", 64, i * 64));
  }
  const text = " repeat".repeat(400) + " suffix";
  const expected = countTokensForModel(text);
  const encode = vi.spyOn(Tiktoken.prototype, "encode");
  expect(count(text)).toEqual(expected);
  expect(count(text)).toEqual(expected);
  expect(encode.mock.calls.map(([piece]) => piece)).toEqual([
    " suffix",
    " suffix"
  ]);
});

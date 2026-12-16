import { describe, expect, it } from "vitest";
import { beamProductStateSchema } from "./product-state.js";

const state = {
  version: 1,
  userId: "user",
  apiToken: "token",
  pepper: "pepper",
  projectId: "project",
  historySha256: "a".repeat(64),
  preparation: { embeddingModel: "qwen3-0.6b" }
};

describe("prepared product state", () => {
  it("preserves credentials and preparation metadata", () => {
    expect(beamProductStateSchema.parse(state)).toEqual(state);
  });
  it.each(["userId", "apiToken", "pepper", "projectId", "historySha256"])(
    "rejects an empty %s",
    (field) => {
      expect(() =>
        beamProductStateSchema.parse({ ...state, [field]: "" })
      ).toThrow();
    }
  );
  it.each([{ version: 2 }, { preparation: null }, { extra: true }])(
    "rejects malformed or unknown state fields: %j",
    (change) => {
      expect(() =>
        beamProductStateSchema.parse({ ...state, ...change })
      ).toThrow();
    }
  );
});

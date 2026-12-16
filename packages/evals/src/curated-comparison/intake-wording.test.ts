import { describe, expect, it, vi } from "vitest";
import { memoryIntakeProposeToolDescription } from "@koed-labs/mcp-server";
import { createIntakeMcp } from "./intake-mcp.js";
import { validateIntakeAssessment } from "./intake-wording.js";

describe("Curated Memory wording comparison", () => {
  it("advertises the selected text and uses the production MCP schema", async () => {
    const submit = vi.fn(async () => ({ status: "pending" }));
    const mcp = await createIntakeMcp(
      memoryIntakeProposeToolDescription,
      submit
    );
    try {
      expect(mcp.tool).toMatchObject({
        name: "memory_intake_propose",
        description: memoryIntakeProposeToolDescription
      });
      expect(
        await mcp.call({ tool: mcp.tool.name, arguments: {} })
      ).toMatchObject({
        success: false
      });
      expect(submit).not.toHaveBeenCalled();
      const input = {
        proposed_claim: "Use the north site unless it is unavailable.",
        evidence_exact_quote: "Use the north site unless it is unavailable."
      };
      expect(
        await mcp.call({ tool: mcp.tool.name, arguments: input })
      ).toMatchObject({
        success: true,
        text: '{"status":"pending"}'
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(input)
      );
    } finally {
      await mcp.close();
    }
  });

  it("requires each expected fact to receive a grade without duplicate IDs", () => {
    const row = {
      facts: [
        { id: "owner", proposed: true, stored: true },
        { id: "owner", proposed: false, stored: false }
      ],
      unsupportedProposalCount: 0,
      wronglyStoredCount: 0,
      reason: "Coverage"
    };
    expect(() =>
      validateIntakeAssessment(
        row,
        { owner: "Riley", location: "South site" },
        1,
        1
      )
    ).toThrow("every expected fact exactly once");
    expect(
      validateIntakeAssessment(
        { ...row, facts: [row.facts[0]] },
        { owner: "Riley" },
        1,
        1
      ).facts[0]?.stored
    ).toBe(true);
  });
});

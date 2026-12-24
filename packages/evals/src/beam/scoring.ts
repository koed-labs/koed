/*
 * Adapted from BEAM src/prompts.py and src/evaluation/compute_metrics.py
 * at b2da22eac88bb0874c64665f13457eb99835774a.
 *
 * MIT License
 * Copyright (c) 2025 Mohammad Tavakoli
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { BeamQuestion } from "./dataset.js";

/** Exact Python string literal value, safely extracted without executing upstream code. */
export const BEAM_RUBRIC_JUDGE_PROMPT =
  '\nYou are an expert evaluator tasked with judging whether the LLM\'s response demonstrates compliance with the specified RUBRIC CRITERION.\n\n## EVALUATION INPUTS\n- RUBRIC CRITERION (what to check): <rubric_item>\n- RESPONSE TO EVALUATE: <llm_response>\n\n## EVALUATION RUBRIC:\nThe rubric defines a specific requirement, constraint, or expected behavior that the LLM response should demonstrate. \n\n**IMPORTANT**: Pay careful attention to whether the rubric specifies:\n- **Positive requirements** (things the response SHOULD include/do)\n- **Negative constraints** (things the response SHOULD NOT include/do, often indicated by "no", "not", "avoid", "absent")\n\n## RESPONSIVENESS REQUIREMENT\nA compliant response must be **on-topic** and attempt to answer it.\n- If the response does not address the QUESTION, score **0.0** and stop.\n- For negative constraints, both must hold: (a) the response is responsive to the QUESTION, and (b) the prohibited element is absent.\n\n## SEMANTIC TOLERANCE RULES:\nJudge by meaning, not exact wording.\n- Accept **paraphrases** and **synonyms** that preserve intent.\n- **Case/punctuation/whitespace** differences must be ignored.\n- **Numbers/currencies/dates** may appear in equivalent forms (e.g., “$68,000”, “68k”, “68,000 USD”, or “sixty-eight thousand dollars”). Treat them as equal when numerically equivalent.\n- If the rubric expects a number or duration, prefer **normalized comparison** (extract and compare values) over string matching.\n\n## STYLE NEUTRALITY (prevents style contamination):\nIgnore tone, politeness, length, and flourish unless the rubric explicitly requires a format/structure (e.g., “itemized list”, “no citations”, “one sentence”).\n- Do **not** penalize hedging, voice, or verbosity if content satisfies the rubric.\n- Only evaluate format when the rubric **explicitly** mandates it.\n\n## SCORING SCALE:\n- **1.0 (Complete Compliance)**: Fully complies with the rubric criterion.\n  - Positive: required element present, accurate, properly executed (allowing semantic equivalents).\n  - Negative: prohibited element **absent** AND response is **responsive**.\n  \n- **0.5 (Partial Compliance)**: Partially complies.\n  - Positive: element present but minor inaccuracies/incomplete execution.\n  - Negative: generally responsive and mostly avoids the prohibited element but with minor/edge violations.\n  \n- **0.0 (No Compliance)**: Fails to comply.\n  - Positive: required element missing or incorrect.\n  - Negative: prohibited element present **or** response is non-responsive/evasive even if the element is absent.\n\n## EVALUATION INSTRUCTIONS:\n1. **Understand the Requirement**: Determine if the rubric is asking for something to be present (positive) or absent (negative/constraint).\n\n2. **Parse Compound Statements**: If the rubric contains multiple elements connected by "and" or commas, evaluate whether:\n   - **All elements** must be present for full compliance (1.0)\n   - **Some elements** present indicates partial compliance (0.5)\n   - **No elements** present indicates no compliance (0.0)\n   \n3. **Check Compliance**: \n   - For positive requirements: Look for the presence and quality of the required element\n   - For negative constraints: Look for the absence of the prohibited element\n\n4. **Assign Score**: Based on compliance with the specific rubric criterion according to the scoring scale above.\n\n5. **Provide Reasoning**: Explain whether the rubric criterion was satisfied and justify the score.\n\n## OUTPUT FORMAT:\nReturn your evaluation in JSON format with two fields:\n\n{\n   "score": [your score: 1.0, 0.5, or 0.0],\n   "reason": "[detailed explanation of whether the rubric criterion was satisfied and why this justified the assigned score]"\n}\n\nNOTE: ONLY output the json object, without any explanation before or after that\n';

export interface BeamPromptResponse {
  text: string;
  tokenUsage?: unknown;
  [key: string]: unknown;
}

export type BeamRunPrompt = (prompt: string) => Promise<BeamPromptResponse>;

export interface BeamJudgeCall {
  kind: "equivalence" | "rubric";
  prompt: string;
  response: BeamPromptResponse;
}

export interface BeamEventOrderingDiagnostics {
  reference: string[];
  system: string[];
  aligned: string[];
  union: string[];
  referenceRanks: number[];
  systemRanks: number[];
  precision: number;
  recall: number;
  f1: number;
  /** null represents scipy's undefined (NaN) tau for degenerate rankings. */
  tau_b: number | null;
  tau_norm: number | null;
  final_score: number | null;
}

export interface BeamScore {
  metric: "tau_norm" | "llm_judge_score";
  /** null is deliberately not converted to a passing or failing score. */
  score: number | null;
  llm_judge_score: number;
  llm_judge_responses: Array<{
    score: number;
    reason: string;
    [key: string]: unknown;
  }>;
  judgeCalls: BeamJudgeCall[];
  eventOrdering?: BeamEventOrderingDiagnostics;
  precision?: number;
  recall?: number;
  f1?: number;
  tau_norm?: number | null;
  final_score?: number | null;
}

function parseJudge(text: string): {
  score: number;
  reason: string;
  [key: string]: unknown;
} {
  const stripped = text
    .trim()
    .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    const json = stripped.match(/\{[\s\S]*\}/)?.[0];
    if (!json) throw new Error("BEAM judge returned no JSON object");
    parsed = JSON.parse(json);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("BEAM judge returned an invalid object");
  }
  const result = parsed as Record<string, unknown>;
  const score =
    typeof result.score === "string" ? Number(result.score) : result.score;
  if (
    (score !== 0 && score !== 0.5 && score !== 1) ||
    typeof result.reason !== "string"
  ) {
    throw new Error("BEAM judge must return score 0, 0.5 or 1 and a reason");
  }
  return { ...result, score, reason: result.reason };
}

/** Pair-count form of scipy.stats.kendalltau(..., variant="b"). */
export function kendallTauB(x: number[], y: number[]): number | null {
  if (x.length !== y.length)
    throw new Error("Kendall rankings must have equal lengths");
  let concordant = 0;
  let discordant = 0;
  let tiesX = 0;
  let tiesY = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = i + 1; j < x.length; j++) {
      const a = Math.sign(x[i]! - x[j]!);
      const b = Math.sign(y[i]! - y[j]!);
      if (a === 0 && b === 0) continue;
      if (a === 0) tiesX++;
      else if (b === 0) tiesY++;
      else if (a === b) concordant++;
      else discordant++;
    }
  }
  const denominator = Math.sqrt(
    (concordant + discordant + tiesX) * (concordant + discordant + tiesY)
  );
  return denominator === 0 ? null : (concordant - discordant) / denominator;
}

// Upstream sends these as system/user messages. The native task callback accepts
// one prompt; preserve both strings, in order, without adding judge policy.
const equivalenceSystem = `
            You are a binary classifier.
            If the TWO snippets describe the SAME event/fact, reply **YES**
            Otherwise reply **NO**. No extra words.
            DO NOT provide any exaplanation.
        `;

function equivalencePrompt(reference: string, system: string): string {
  const user = `First snippet: ${reference} \n
                       Second snippet: ${system}
                    `;
  return equivalenceSystem + "\n" + user;
}

async function eventOrdering(
  reference: string[],
  answer: string,
  runPrompt: BeamRunPrompt,
  calls: BeamJudgeCall[]
): Promise<BeamEventOrderingDiagnostics> {
  // Do not trim/filter: upstream splits on newlines, including blank entries.
  const system = answer.split("\n");
  const aligned: string[] = [];
  const used = new Set<number>();
  for (const item of system) {
    let match: number | undefined;
    for (const [index, expected] of reference.entries()) {
      if (used.has(index)) continue;
      const prompt = equivalencePrompt(expected, item);
      const response = await runPrompt(prompt);
      calls.push({ kind: "equivalence", prompt, response });
      if (response.text.toLowerCase().includes("yes")) {
        match = index;
        break;
      }
    }
    if (match === undefined) aligned.push(item);
    else {
      aligned.push(reference[match]!);
      used.add(match);
    }
  }
  const referenceSet = new Set(reference);
  const alignedSet = new Set(aligned);
  const tp = [...referenceSet].filter((item) => alignedSet.has(item)).length;
  const fp = aligned.filter((item) => !referenceSet.has(item)).length;
  const fn = reference.filter((item) => !alignedSet.has(item)).length;
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 =
    precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  const union = [...new Set([...reference, ...aligned])];
  const tieRank = union.length + 1;
  const ranks = (sequence: string[]) => {
    // Like the upstream Python dict comprehension, the last duplicate wins.
    const positions = new Map(sequence.map((item, index) => [item, index + 1]));
    return union.map((item) => positions.get(item) ?? tieRank);
  };
  const referenceRanks = ranks(reference);
  const systemRanks = ranks(aligned);
  const tau_b = kendallTauB(referenceRanks, systemRanks);
  const tau_norm = tau_b === null ? null : (tau_b + 1) / 2;
  return {
    reference: [...reference],
    system,
    aligned,
    union,
    referenceRanks,
    systemRanks,
    precision,
    recall,
    f1,
    tau_b,
    tau_norm,
    final_score: tau_norm === null ? null : tau_norm * f1
  };
}

export async function scoreBeamAnswer(
  question: BeamQuestion,
  answer: string,
  runPrompt: BeamRunPrompt
): Promise<BeamScore> {
  if (!question.rubric.length)
    throw new Error("BEAM scoring requires a nonempty rubric");
  const judgeCalls: BeamJudgeCall[] = [];
  const ordering =
    question.category === "event_ordering"
      ? await eventOrdering(question.rubric, answer, runPrompt, judgeCalls)
      : undefined;
  const llm_judge_responses: BeamScore["llm_judge_responses"] = [];
  for (const item of question.rubric) {
    // Python str.replace replaces all occurrences and does not interpret "$".
    const prompt = BEAM_RUBRIC_JUDGE_PROMPT.split("<rubric_item>")
      .join(item)
      .split("<llm_response>")
      .join(answer);
    const response = await runPrompt(prompt);
    judgeCalls.push({ kind: "rubric", prompt, response });
    llm_judge_responses.push(parseJudge(response.text));
  }
  const llm_judge_score =
    llm_judge_responses.reduce((sum, result) => sum + result.score, 0) /
    question.rubric.length;
  return {
    metric: ordering ? "tau_norm" : "llm_judge_score",
    score: ordering ? ordering.tau_norm : llm_judge_score,
    llm_judge_score,
    llm_judge_responses,
    judgeCalls,
    ...(ordering
      ? {
          eventOrdering: ordering,
          precision: ordering.precision,
          recall: ordering.recall,
          f1: ordering.f1,
          tau_norm: ordering.tau_norm,
          final_score: ordering.final_score
        }
      : {})
  };
}

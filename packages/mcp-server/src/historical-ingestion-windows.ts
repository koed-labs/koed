import { z } from "zod";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AUTOMATIC_HISTORICAL_CONVERSATION_CAP,
  parseHistoryLookback,
  type HistoryLookback,
  historicalConversationFamilies
} from "@koed-labs/shared";
import type { HistoricalCandidateSelection } from "./historical-ingestion-coordinator.js";

const DAY_MS = 86_400_000;
export type HistoryDepth = HistoryLookback;
export interface HistoricalWindowConfig {
  lookbackDays?: HistoryDepth;
  windowDays: number;
}
export interface HistoricalPage {
  start: number;
  end: number;
  from: string;
  through: string;
}
export interface HistoricalWindowState {
  anchorAt: string;
  lookbackDays: HistoryDepth;
  windowDays: number;
  pages: HistoricalPage[];
  pageIndex: number;
  rawFinished?: boolean;
}

const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)));
const positiveDays = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value * DAY_MS));

export const historicalWindowStateSchema = z.object({
  anchorAt: timestamp,
  lookbackDays: z.union([z.literal("all"), positiveDays]),
  windowDays: positiveDays,
  pageIndex: z.number().int().nonnegative(),
  rawFinished: z.boolean().optional(),
  pages: z.array(
    z.object({
      from: timestamp,
      through: timestamp,
      start: z.number().int().nonnegative(),
      end: z.number().int().positive()
    })
  )
});

export function newConversationsOnly(env: NodeJS.ProcessEnv) {
  return env.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS?.trim() === "none";
}

export function readHistoricalWindowConfig(
  env: NodeJS.ProcessEnv
): HistoricalWindowConfig {
  const days = (key: string, raw: string): number => {
    const value = Number(raw);
    if (
      !/^\d+$/.test(raw) ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      !Number.isSafeInteger(value * DAY_MS)
    ) {
      throw new Error(`${key} must be a positive whole number of days`);
    }
    return value;
  };
  const widthKey = "MEMORY_HISTORICAL_IMPORT_WINDOW_DAYS";
  const lookbackDays = parseHistoryLookback(
    env.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS
  );
  const width = env[widthKey]?.trim();
  return {
    ...(lookbackDays !== undefined ? { lookbackDays } : {}),
    windowDays: width ? days(widthKey, width) : 7
  };
}

// Legacy coordinator state did not record the selection date. The watcher
// records activation independently and retains it across runs.
export function watcherActivation(
  koedHome: string,
  client: string
): string | undefined {
  try {
    const watcher: unknown = JSON.parse(
      readFileSync(
        path.join(koedHome, "state", `${client}-transcript-watcher.json`),
        "utf8"
      )
    );
    if (
      typeof watcher === "object" &&
      watcher !== null &&
      "activatedAt" in watcher &&
      typeof watcher.activatedAt === "string" &&
      Number.isFinite(Date.parse(watcher.activatedAt))
    ) {
      return watcher.activatedAt;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

export function scheduleHistoricalPages(
  ordered: HistoricalCandidateSelection[],
  anchorAt: string,
  lookbackDays: HistoryDepth,
  windowDays: number,
  processed: HistoricalCandidateSelection[] = []
) {
  const anchor = Date.parse(anchorAt);
  const width = windowDays * DAY_MS;
  const earliest =
    lookbackDays === "all"
      ? -8.64e15
      : Math.max(-8.64e15, anchor - lookbackDays * DAY_MS);
  const selections = [...processed];
  const known = new Set(processed.map((selection) => selection.candidateId));
  const pages: HistoricalPage[] = [];
  let pageSize = 0;
  for (const family of historicalConversationFamilies(ordered)) {
    const activity = family.reduce(
      (last, s) => Math.max(last, Date.parse(s.latestActivityAt)),
      -Infinity
    );
    if (!(activity >= earliest && activity <= anchor)) continue;
    const remaining = family.filter(
      (selection) => !known.has(selection.candidateId)
    );
    if (!remaining.length) continue;
    // [from, through], with the shared boundary assigned to the newer week.
    const index = Math.max(0, Math.ceil((anchor - activity) / width) - 1);
    const from = new Date(
      Math.max(earliest, anchor - (index + 1) * width)
    ).toISOString();
    const through = new Date(
      anchor - index * width - (index ? 1 : 0)
    ).toISOString();
    let page = pages.at(-1);
    if (
      !page ||
      page.from !== from ||
      pageSize >= AUTOMATIC_HISTORICAL_CONVERSATION_CAP
    ) {
      page = {
        from,
        through,
        start: selections.length,
        end: selections.length
      };
      pages.push(page);
      pageSize = 0;
    }
    for (const selection of remaining) selections.push(selection);
    page.end = selections.length;
    pageSize++;
  }
  return {
    selections,
    history: { anchorAt, lookbackDays, windowDays, pages, pageIndex: 0 }
  };
}

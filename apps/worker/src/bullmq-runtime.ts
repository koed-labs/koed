import { createRequire } from "node:module";

const load = createRequire(import.meta.url);

// The local backend never needs Redis. Keep queue construction synchronous.
export const loadBullmq = () => load("bullmq") as typeof import("bullmq");

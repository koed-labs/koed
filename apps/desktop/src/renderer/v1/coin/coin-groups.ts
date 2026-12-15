import type { CoinAge } from "./coin-age.js";

/** Home and each Project cluster keep recent Conversations loose. */
export const LOOSE_COIN_LIMIT = 24;
export const ROLL_SIZE = 20;
export const CHEST_SIZE = 10 * ROLL_SIZE;
const KEEP_LOOSE_ROLLS = 4;

export type CoinGroup<T> = {
  id: string;
  kind: "roll" | "chest";
  coins: T[];
};

/** Only tarnished coins beyond the newest 24 can be packed.
 * A short remainder stays loose. Opening a chest or releasing a roll
 * keeps the other groups and their keyboard focus targets in place. */
export function packCoins<T extends { latestAt: string; age: CoinAge }>(
  source: readonly T[],
  key: (coin: T) => string,
  openChestId?: string,
  released?: ReadonlySet<string>
) {
  const sorted = [...source].sort(
    (a, b) =>
      (Date.parse(b.latestAt) || 0) - (Date.parse(a.latestAt) || 0) ||
      key(a).localeCompare(key(b))
  );
  const rolls: CoinGroup<T>[] = [];
  const coins: T[] = [];
  const eligible: T[] = [];
  for (const [index, coin] of sorted.entries()) {
    if (index < LOOSE_COIN_LIMIT || coin.age !== "aged") coins.push(coin);
    else eligible.push(coin);
  }
  // Pack from the oldest end so new arrivals don't reshuffle existing rolls.
  const start = eligible.length % ROLL_SIZE;
  coins.push(...eligible.slice(0, start));
  // Keep at least four full rolls beside the chests. Chest boundaries stay
  // anchored to the oldest coin, including while one chest is open.
  const chests = Math.max(
    0,
    Math.floor((eligible.length - KEEP_LOOSE_ROLLS * ROLL_SIZE) / CHEST_SIZE)
  );
  const chestStart = eligible.length - chests * CHEST_SIZE;
  for (let at = start; at < eligible.length;) {
    const end = at + (at < chestStart ? ROLL_SIZE : CHEST_SIZE);
    const id = key(eligible[at]!);
    const chunk = eligible.slice(at, end);
    if (
      chunk.length === CHEST_SIZE &&
      id !== openChestId &&
      !chunk.some((coin) => released?.has(key(coin)))
    ) {
      rolls.push({ id, kind: "chest", coins: chunk });
    } else {
      for (let i = 0; i < chunk.length; i += ROLL_SIZE) {
        const members = chunk.slice(i, i + ROLL_SIZE);
        // An inventory refresh can move a released coin between groups.
        // Leave the entire affected roll loose rather than pack a partial roll.
        if (members.some((coin) => released?.has(key(coin))))
          coins.push(...members);
        else rolls.push({ id: key(members[0]!), kind: "roll", coins: members });
      }
    }
    at = end;
  }
  return { coins, rolls };
}

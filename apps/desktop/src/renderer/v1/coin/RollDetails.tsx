import { Button } from "@koed-labs/ui";
import { CoinFace, type CoinLook } from "./ConversationCoin.js";
import type { CoinGroup } from "./coin-groups.js";

type PackedGroup = {
  kind: CoinGroup<unknown>["kind"];
  coins: readonly { latestAt: string }[];
};

const rollDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric"
});
export const rollLabel = (roll: PackedGroup) =>
  `${roll.kind === "chest" ? "Treasure chest" : "Roll"} of ${roll.coins.length} Conversations`;
export const rollLook = (roll: PackedGroup): CoinLook => ({
  client: null,
  turns: 0,
  age: "aged",
  count: roll.coins.length
});
export function RollDetails({
  roll,
  onUnroll
}: {
  roll: PackedGroup;
  onUnroll: () => void;
}) {
  const dates = roll.coins
    .map((coin) => Date.parse(coin.latestAt))
    .filter(Number.isFinite);
  const range = dates.length
    ? rollDate.formatRange(Math.min(...dates), Math.max(...dates))
    : null;
  return (
    <div className="v1-project-roll-preview">
      <span className="v1-project-roll-sprite" aria-hidden="true">
        <CoinFace
          look={rollLook(roll)}
          vectorSize={roll.kind === "chest" ? 30 : 24}
        />
      </span>
      <div className="v1-project-roll-info">
        <strong>{roll.coins.length} Conversations</strong>
        {range && <span>Last active {range}</span>}
      </div>
      <Button size="sm" variant="outline" onClick={onUnroll}>
        {roll.kind === "chest" ? "Open chest" : "Unroll coins"}
      </Button>
    </div>
  );
}

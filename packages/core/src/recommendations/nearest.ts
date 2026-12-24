export interface ComparisonItem {
  kind: "request" | "leaf";
  /** A unit-length vector produced under one exact document contract. */
  vector: readonly number[];
}

export interface ComparableConversation {
  id: string;
  items: readonly ComparisonItem[];
}

/** Closest match for an item in a Conversation. Undefined when the Conversation
 * has no item of the same kind. */
export type ItemMatch = (
  item: ComparisonItem,
  conversation: ComparableConversation
) => number | undefined;

/**
 * Compare each pair of vectors once. Requests are compared only with requests
 * and Leaves only with Leaves, because their text differs in form. `charge`
 * sees every new comparison before it runs, so a caller can enforce its limits.
 */
export function itemMatcher(
  conversations: readonly ComparableConversation[],
  charge: (comparisons: number) => void
): ItemMatch {
  const itemPositions = new Map<ComparisonItem, number>();
  const conversationPositions = new Map<ComparableConversation, number>();
  const vectors: Float32Array[] = [];
  for (const conversation of conversations) {
    conversationPositions.set(conversation, conversationPositions.size);
    for (const item of conversation.items) {
      if (itemPositions.has(item)) continue;
      if (vectors[0] && vectors[0].length !== item.vector.length)
        throw new Error("Compared vectors must share one contract");
      itemPositions.set(item, vectors.length);
      vectors.push(Float32Array.from(item.vector));
    }
  }
  const position = <T>(positions: Map<T, number>, value: T) => {
    const found = positions.get(value);
    if (found === undefined)
      throw new Error("Compared items must belong to the prepared set");
    return found;
  };
  const pairs: (Float32Array | undefined)[] = [];
  const similarity = (a: number, b: number) => {
    const high = Math.max(a, b);
    const low = Math.min(a, b);
    const row = (pairs[high] ??= new Float32Array(high + 1).fill(NaN));
    if (!Number.isNaN(row[low]!)) return row[low]!;
    charge(1);
    const x = vectors[high]!;
    const y = vectors[low]!;
    let dot = 0;
    for (let i = 0; i < x.length; i++) dot += x[i]! * y[i]!;
    return (row[low] = dot);
  };
  // -Infinity records that the Conversation has no item of this kind.
  const matches: (Float32Array | undefined)[] = [];
  return (item, conversation) => {
    const at = position(itemPositions, item);
    const target = position(conversationPositions, conversation);
    const row = (matches[at] ??= new Float32Array(
      conversationPositions.size
    ).fill(NaN));
    if (Number.isNaN(row[target]!)) {
      let best = -Infinity;
      for (const candidate of conversation.items)
        if (candidate.kind === item.kind)
          best = Math.max(
            best,
            similarity(at, position(itemPositions, candidate))
          );
      row[target] = best;
    }
    return row[target] === -Infinity ? undefined : row[target]!;
  };
}

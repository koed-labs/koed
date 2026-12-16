import { createHash } from "node:crypto";
import { compareIds, groupBy } from "./identity.js";

export const searchLimits = {
  exhaustiveBucketSize: 24,
  referenceBucketSize: 64,
  projectionCount: 2,
  projectionWindow: 8,
  candidateClustersPerItem: 2,
  distinctMembersPerCluster: 12
} as const;

type Vector = readonly number[];

export interface SearchItem<T> {
  id: string;
  value: T;
  vectors: readonly Vector[];
  sessionId: string;
}

interface SearchUnit<T> {
  items: SearchItem<T>[];
  vectors: readonly Vector[];
  sessions: number;
}

export interface SearchOptions {
  reference?: boolean;
  checkpoint: () => void;
  charge: (count: number) => void;
  observeQuery?: (elapsedMs: number) => void;
}

export function searchDiagnostics() {
  return {
    exhaustiveBuckets: 0,
    boundedBuckets: 0,
    vectorEquivalentItems: 0,
    neighbourClustersConsidered: 0,
    comparisons: 0,
    belowThreshold: 0,
    incoherentClusterRejections: 0,
    clusterCapacityRejections: 0,
    radiusCertifiedAdmissions: 0,
    pivotRepresentatives: 0,
    skippedNeighbourClusters: 0
  };
}

export type SearchDiagnostics = ReturnType<typeof searchDiagnostics>;

export function dotProduct(left: Vector, right: Vector) {
  let dot = 0;
  for (let i = 0; i < left.length; i++) dot += left[i]! * right[i]!;
  return dot;
}

function vectorHash(vector: Vector) {
  const values = Float64Array.from(vector);
  return createHash("sha256").update(Buffer.from(values.buffer)).digest("hex");
}

function vectorSignature(vectors: readonly Vector[]) {
  return [...new Set(vectors.map(vectorHash))].sort().join(":");
}

function projection(vector: Vector, pass: number) {
  // Fixed signed projections make index order independent of input order.
  let score = 0;
  for (let i = 0; i < vector.length; i++) {
    const bits = Math.imul(i + 1, pass ? 0x85ebca6b : 0x9e3779b1);
    const sign = (bits ^ (bits >>> 16)) & 1 ? 1 : -1;
    score += vector[i]! * sign;
  }
  return score;
}

function projectionNeighbours<T>(
  units: SearchUnit<T>[],
  checkpoint: () => void
) {
  const indexes = Array.from(
    { length: searchLimits.projectionCount },
    (_, pass) =>
      units
        .flatMap((unit, index) => {
          checkpoint();
          return unit.vectors.map((vector) => ({
            index,
            score: projection(vector, pass)
          }));
        })
        .sort((a, b) => a.score - b.score || a.index - b.index)
  );
  const neighbours = units.map(() => new Set<number>());
  for (const points of indexes) {
    for (const [position, point] of points.entries()) {
      checkpoint();
      const nearby = neighbours[point.index]!;
      for (let step = 1; step <= searchLimits.projectionWindow; step++) {
        // Only preceding units in stable admission order can be consulted.
        for (const other of [
          points[position - step],
          points[position + step]
        ]) {
          if (other && other.index < point.index) nearby.add(other.index);
        }
      }
    }
  }
  return neighbours;
}

export interface SimilarityGroup<T> {
  members: T[];
  representative: T;
  coherence: number;
}

export function searchUpperBound<T>(
  items: readonly SearchItem<T>[],
  reference: boolean
) {
  let vectors = 0;
  let maxChunks = 0;
  let exhaustivePairs = 0;
  for (const { vectors: chunks } of items) {
    exhaustivePairs += vectors * chunks.length;
    vectors += chunks.length;
    maxChunks = Math.max(maxChunks, chunks.length);
  }
  return reference || items.length <= searchLimits.exhaustiveBucketSize
    ? exhaustivePairs
    : Math.min(
        exhaustivePairs,
        vectors *
          maxChunks *
          searchLimits.candidateClustersPerItem *
          searchLimits.distinctMembersPerCluster
      );
}

export function searchBucket<T>(
  items: SearchItem<T>[],
  threshold: number,
  crossSessionCoherence: boolean,
  options: SearchOptions,
  diagnostics: SearchDiagnostics
): SimilarityGroup<T>[] {
  if (options.reference && items.length > searchLimits.referenceBucketSize)
    throw new Error("Exhaustive reference exceeds its per-bucket size limit");
  const exhaustive =
    options.reference || items.length <= searchLimits.exhaustiveBucketSize;
  const ordered = items.sort((a, b) => compareIds(a.id, b.id));
  const grouped = exhaustive
    ? ordered.map((item) => [item])
    : [
        ...groupBy(ordered, ({ vectors }) => {
          options.checkpoint();
          return vectorSignature(vectors);
        }).values()
      ];
  if (!exhaustive) {
    const locality = grouped
      .map((entries) => ({
        entries,
        score: projection(entries[0]!.vectors[0]!, 0)
      }))
      .sort(
        (a, b) =>
          a.score - b.score || compareIds(a.entries[0]!.id, b.entries[0]!.id)
      );
    for (const [index, { entries }] of locality.entries())
      grouped[index] = entries;
  }
  const units = grouped.map((entries): SearchUnit<T> => ({
    items: entries,
    vectors: entries[0]!.vectors,
    sessions: new Set(entries.map(({ sessionId }) => sessionId)).size
  }));
  if (exhaustive) diagnostics.exhaustiveBuckets++;
  else diagnostics.boundedBuckets++;
  diagnostics.vectorEquivalentItems += items.length - units.length;

  const neighbours = exhaustive
    ? undefined
    : projectionNeighbours(units, options.checkpoint);
  const assignments: number[] = [];
  interface Cluster {
    indexes: number[];
    sums: number[];
    minimum: number;
    minimumPivot: number;
    oneSessionId: string | undefined;
    approximate: boolean;
  }
  const clusters: Cluster[] = [];

  for (const [index, unit] of units.entries()) {
    options.checkpoint();
    const started =
      options.observeQuery && clusters.length ? performance.now() : undefined;
    const adjacent = neighbours
      ? new Set([...neighbours[index]!].map((other) => assignments[other]!))
      : clusters.keys();
    if (adjacent instanceof Set && !adjacent.size && clusters.length) {
      adjacent.add(clusters.length - 1);
      adjacent.add(0);
    }
    let best:
      | {
          index: number;
          minimum: number;
          scores: number[] | undefined;
          pivot: number;
        }
      | undefined;
    let checked = 0;
    for (const at of adjacent) {
      const existing = clusters[at]!;
      if (!exhaustive && checked >= searchLimits.candidateClustersPerItem) {
        diagnostics.skippedNeighbourClusters++;
        continue;
      }
      checked++;
      diagnostics.neighbourClustersConsidered++;
      let pivot = 1;
      if (!exhaustive) {
        const pivotVector = units[existing.indexes[0]!]!.vectors[0]!;
        options.charge(unit.vectors.length);
        diagnostics.comparisons += unit.vectors.length;
        pivot = -1;
        for (const left of unit.vectors) {
          options.checkpoint();
          pivot = Math.max(pivot, dotProduct(left, pivotVector));
        }
        pivot = Math.min(1, pivot);
        const radius = existing.minimumPivot;
        const lower =
          pivot * radius -
          Math.sqrt((1 - pivot * pivot) * (1 - radius * radius));
        // Two members in the same angular ball meet the threshold by the
        // spherical triangle inequality. Use a numerical margin for inference.
        if (pivot > 0 && radius > 0 && lower >= threshold + 1e-12) {
          if (
            !best ||
            lower > best.minimum ||
            (lower === best.minimum && at < best.index)
          )
            best = { index: at, scores: undefined, minimum: lower, pivot };
          continue;
        }
        if (existing.indexes.length >= searchLimits.distinctMembersPerCluster) {
          diagnostics.clusterCapacityRejections++;
          continue;
        }
      }
      const scores: number[] = [];
      let minimum = 1;
      for (const [position, member] of existing.indexes.entries()) {
        const other = units[member]!;
        const startAt = !exhaustive && position === 0 ? 1 : 0;
        const count = unit.vectors.length * (other.vectors.length - startAt);
        let similarity = startAt ? pivot : -1;
        if (count) {
          options.charge(count);
          diagnostics.comparisons += count;
          for (const left of unit.vectors) {
            options.checkpoint();
            for (let i = startAt; i < other.vectors.length; i++) {
              similarity = Math.max(
                similarity,
                dotProduct(left, other.vectors[i]!)
              );
            }
          }
        }
        similarity = Math.min(1, similarity);
        if (similarity < threshold) {
          diagnostics.belowThreshold++;
          if (scores.length) diagnostics.incoherentClusterRejections++;
          break;
        }
        minimum = Math.min(minimum, similarity);
        scores.push(similarity);
      }
      if (
        scores.length === existing.indexes.length &&
        (!best ||
          minimum > best.minimum ||
          (minimum === best.minimum && at < best.index))
      )
        best = { index: at, scores, minimum, pivot };
    }

    if (started !== undefined)
      options.observeQuery?.(performance.now() - started);
    if (!best) {
      assignments.push(clusters.length);
      clusters.push({
        indexes: [index],
        sums: [unit.items.length],
        minimum: 1,
        minimumPivot: 1,
        oneSessionId:
          unit.sessions === 1 ? unit.items[0]!.sessionId : undefined,
        approximate: false
      });
      continue;
    }
    assignments.push(best.index);
    const cluster = clusters[best.index]!;
    const session = unit.sessions === 1 ? unit.items[0]!.sessionId : undefined;
    const crossSession =
      !crossSessionCoherence || !session || session !== cluster.oneSessionId;
    if (best.scores) {
      let sum = unit.items.length;
      for (const [position, score] of best.scores.entries()) {
        const other = units[cluster.indexes[position]!]!;
        if (!cluster.approximate) {
          cluster.sums[position]! += score * unit.items.length;
          sum += score * other.items.length;
        }
        if (
          crossSession &&
          (!crossSessionCoherence ||
            !session ||
            other.sessions > 1 ||
            session !== other.items[0]!.sessionId)
        )
          cluster.minimum = Math.min(cluster.minimum, score);
      }
      if (!cluster.approximate) cluster.sums.push(sum);
    } else {
      diagnostics.radiusCertifiedAdmissions++;
      cluster.approximate = true;
      if (crossSession)
        cluster.minimum = Math.min(cluster.minimum, best.minimum);
    }
    if (crossSessionCoherence && crossSession) cluster.oneSessionId = undefined;
    cluster.indexes.push(index);
    cluster.minimumPivot = Math.min(cluster.minimumPivot, best.pivot);
  }

  return clusters.map(({ indexes, sums, minimum, approximate }) => {
    let best = 0;
    if (approximate) diagnostics.pivotRepresentatives++;
    else
      for (let i = 1; i < indexes.length; i++) {
        if (
          sums[i]! > sums[best]! ||
          (sums[i] === sums[best] &&
            compareIds(
              units[indexes[i]!]!.items[0]!.id,
              units[indexes[best]!]!.items[0]!.id
            ) < 0)
        )
          best = i;
      }
    return {
      members: indexes.flatMap((index) =>
        units[index]!.items.map(({ value }) => value)
      ),
      representative: units[indexes[best]!]!.items[0]!.value,
      coherence: minimum
    };
  });
}

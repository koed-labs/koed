import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AiClientLogo } from "../../views/personal/AiClientLogo.js";
import type { ConversationDescription } from "@koed-labs/kin-engine";
import { pixelkinEngineAvailable } from "../pixelkin/stage.js";
import { CountCoin } from "../project-management/ProjectCoins.js";
import {
  currentKinResolution,
  subscribeKinResolution
} from "../../state/kin-resolution.js";
import { CoinArtwork, type CoinClient } from "./CoinArtwork.js";
import type { CoinAge } from "./coin-age.js";
import { CHEST_SIZE } from "./coin-groups.js";
import { COIN_FRAME, clientFaceMark, paintCoin } from "./coin-paint.js";
import "./coin.css";

/** What a coin shows, in the app's terms; kin-engine decides how. */
export type CoinLook = {
  client: CoinClient;
  /** Silver outside the viewed Project, gold inside it. Home's floor has no
   * viewed Project, so leaves it out. */
  membership?: "inside" | "outside";
  age?: CoinAge;
  /** Conversation turns: a thin dime to a heavy doubloon. */
  turns: number;
  /** Lying on the floor (the default), or standing: held, thrown, falling. */
  pose?: "lying" | "standing";
  /** Warm light, 0 to 1: a coin on its way into a Kin. */
  glow?: number;
  /** A standing coin turned end over end, in radians: a thrown coin. */
  tumble?: number;
  /** Conversations packed together: a roll or a treasure chest. */
  count?: number;
};

/** How far a standing coin tips back towards the viewer, in radians. */
const FACING_TILT = -0.3;

/** A tumbling coin is drawn at one of this many turns, each rendered once
 * and cached, so a spinning coin only swaps images. */
const TUMBLE_STEPS = 32;
const TUMBLE_STEP = (2 * Math.PI) / TUMBLE_STEPS;

/** The turn to draw for `tumble`, snapped to a cached step. */
const tumbleStep = (tumble: number) => {
  const step = Math.round(tumble / TUMBLE_STEP) % TUMBLE_STEPS;
  return (step < 0 ? step + TUMBLE_STEPS : step) * TUMBLE_STEP;
};

/** The vector coin's width: kin-engine's floor sizes, 14 to 28 pixels. */
export const fallbackCoinSize = (turns: number) =>
  Math.round(
    14 + 14 * Math.max(0, Math.min(1, Math.log2(Math.max(turns, 1)) / 7))
  );

/**
 * A Conversation's coin. kin-engine draws it with the Kin's renderer; without
 * WebGL2 it falls back to the vector coin, `vectorSize` pixels wide.
 */
export function CoinFace({
  look,
  vectorSize,
  hover
}: {
  look: CoinLook;
  vectorSize?: number;
  /** Shown only while its `.v1-coin-host` is hovered or focused ("show"),
   * or hidden then ("hide"). */
  hover?: "show" | "hide";
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [vector, setVector] = useState(() => !pixelkinEngineAvailable());
  const { client, membership, age, turns, glow, count } = look;
  const chest = count !== undefined && count >= CHEST_SIZE;
  const pose = look.pose ?? "lying";
  const turn = pose === "standing" ? tumbleStep(look.tumble ?? 0) : 0;
  // Repaint at the new density when the Kin's resolution setting changes.
  const resolution = useSyncExternalStore(
    subscribeKinResolution,
    currentKinResolution
  );
  useLayoutEffect(() => {
    const target = canvas.current;
    if (vector || !target) return;
    const mark = client && clientFaceMark(client);
    const member = membership && { membership };
    const description: ConversationDescription = count
      ? // A packed group keeps kin-engine's angled presentation.
        { ...member, age: age ?? "current", count }
      : {
          ...member,
          age: age ?? "current",
          weight: turns,
          pose:
            pose === "standing"
              ? // Tipped back a little, so the face looks up at the viewer and
                // the edge shows below it, as a lying coin's does. A thrown coin
                // turns end over end from there, drawn by the engine with its
                // edge and light where they belong at every turn.
                { kind: "tumbling", angle: FACING_TILT + turn }
              : { kind: "lying" },
          ...(glow && { glow }),
          ...(mark && { faceMark: mark })
        };
    if (!paintCoin(target, description)) setVector(true);
  }, [
    vector,
    client,
    membership,
    age,
    turns,
    pose,
    glow,
    turn,
    count,
    resolution
  ]);

  if (!vector)
    return (
      <canvas
        ref={canvas}
        className="v1-coin-canvas"
        data-chest={chest || undefined}
        data-pose={pose}
        data-hover={hover}
        width={COIN_FRAME}
        height={COIN_FRAME}
        aria-hidden="true"
      />
    );
  const size =
    vectorSize ?? (chest ? 40 : count ? 28 : fallbackCoinSize(turns));
  return (
    <span
      className="v1-coin-vector"
      data-pose={pose}
      data-hover={hover}
      data-age={age}
      data-membership={membership}
      data-packed={count ? "" : undefined}
      data-chest={chest || undefined}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {chest ? (
        <TreasureChest />
      ) : count ? (
        <CountCoin count={count} tone="gold" />
      ) : (
        <CoinArtwork client={client} />
      )}
    </span>
  );
}

/** Side, lid and latch stay legible in the 24px map footer. */
function TreasureChest() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <path fill="#462326" d="M1 22V10Q1 2 7 2h18q6 0 6 10v16H5z" />
      <path fill="#aa512d" d="M2 11q0-8 5-8h17q5 0 6 9H6zm5 4h23v10H7z" />
      <path fill="#763623" d="m2 12 4 3v10l-4-4zM2 10q0-7 3-7l3 9z" />
      <path fill="#e2a845" d="M2 10l5 2h24v2H7l-5-2zm0 11 5 4h24v2H6l-4-4z" />
      <path
        fill="#ffce6a"
        d="M5 3h3q4 2 4 9v14H9V12Q9 5 5 3zm17 0h3q4 2 4 9v14h-3V12q0-7-4-9z"
      />
      <path fill="#fff0ac" d="M16 10h6v9h-6z" />
      <path fill="#3b2124" d="M18 12h2v5h-2z" />
    </svg>
  );
}

/**
 * A coin lying on a stage floor that stands up to face the viewer while its
 * host (a `.v1-coin-host` button) is hovered or focused, as Home's coins
 * always have. Both poses are rendered once and cached, so hovering only
 * swaps images.
 */
export function RestingCoin({
  look,
  vectorSize
}: {
  look: CoinLook;
  vectorSize?: number;
}) {
  return (
    <>
      <CoinFace
        look={{ ...look, pose: "lying" }}
        hover="hide"
        {...(vectorSize !== undefined && { vectorSize })}
      />
      <CoinFace
        look={{ ...look, pose: "standing" }}
        hover="show"
        {...(vectorSize !== undefined && { vectorSize })}
      />
    </>
  );
}

/** The hover card above a coin, as on Home's floor: the AI Client's mark,
 * the Conversation's title and, when given, how long ago it was active. */
export function CoinTip({
  client,
  title,
  ago
}: {
  client: CoinClient;
  title: string;
  ago?: string;
}) {
  return (
    <span className="v1-coin-tip" role="tooltip">
      {client && (
        <span className="v1-coin-tip-client" aria-hidden="true">
          <AiClientLogo id={client} />
        </span>
      )}
      <span className="v1-coin-tip-title">{title}</span>
      {ago && <span className="v1-coin-tip-ago">{ago}</span>}
    </span>
  );
}

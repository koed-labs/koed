import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { Button } from "@koed-labs/ui";
import { Layers } from "lucide-react";
import { coinAge } from "../coin/coin-age.js";
import { frontOffset, rollKey } from "./home-floor-layout.js";
import { packCoins } from "../coin/coin-groups.js";
import { RollDetails } from "../coin/RollDetails.js";
import { ConversationRow } from "../conversation/ConversationRow.js";
import {
  ReadRecallBatch,
  type RecallBatch,
  type RecallLoader
} from "../conversation/ReadRecallBatch.js";
import type { ConversationSummaryCards } from "../conversation/use-conversation-summary.js";
import { SidebarPinsContext } from "../use-sidebar-pins.js";
import type { HomeLooseConversation, HomeProps } from "./Home.js";
import { projectRows } from "./project-collections.js";
import { HomeOverview } from "./HomeOverview.js";

export type HomePreview = {
  load: RecallLoader | undefined;
  revision: string;
  summaryCards: ConversationSummaryCards | null;
  actions: (key: string, projectId?: string) => ReactNode;
  onOpenQuestion: (id: string, opener: HTMLElement) => void;
};

function SelectedConversation({
  row,
  origin,
  preview,
  onOpen
}: {
  row: HomeLooseConversation;
  origin: string | undefined;
  preview: HomePreview | undefined;
  onOpen: (key: string) => void;
}) {
  const { pins } = useContext(SidebarPinsContext);
  const [read, setRead] = useState<RecallBatch | null>(null);
  const load = preview?.load;
  const current =
    read?.load === load && read?.sessionIds === row.sessionId ? read : null;
  const recall = current?.result?.conversations.find(
    (entry) => entry.sessionId === row.sessionId
  );
  return (
    <ul className="v1-project-coin-preview">
      {preview &&
        row.sessionId &&
        load &&
        current?.revision !== preview.revision && (
          <ReadRecallBatch
            key={current?.revision ?? "unread"}
            sessionIds={row.sessionId}
            load={load}
            revision={preview.revision}
            onRead={setRead}
          />
        )}
      <ConversationRow
        row={row}
        recall={recall}
        indexAvailable={
          !load || !row.sessionId
            ? false
            : current
              ? !!recall && current.result?.indexAvailable
              : undefined
        }
        pinned={!!row.aliases?.some((alias) => pins.includes(alias))}
        active
        quickRead
        alwaysExpanded
        defaultExpanded
        summaryCards={preview?.summaryCards}
        now={Date.now()}
        onOpen={() => onOpen(row.key)}
        onOpenQuestion={preview?.onOpenQuestion}
        actions={preview?.actions(row.key, origin)}
      />
    </ul>
  );
}

type Selection = {
  kind: "coin" | "roll" | "client" | "project";
  key: string;
  origin?: string;
};
type Expansion = { id: string; x: number; y: number };

export function useHomeFloor(home: HomeProps, now: number) {
  const {
    looseConversations: source = [],
    onOpenConversation: onOpen,
    preview
  } = home;
  const root = useRef<HTMLElement>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const projects = useMemo(
    () => projectRows(home.conversations, now),
    [home.conversations, now]
  );
  const [chest, setChest] = useState<string>();
  const [expanded, setExpanded] = useState<Expansion>();
  const focus = useRef<Selection | null>(null);
  const packed = useMemo(() => {
    const date = new Date(now);
    const coins = source.map((row) => ({
      ...row,
      age: coinAge(row.latestAt, date),
      frontOffset: frontOffset(row.latestAt, now)
    }));
    return packCoins(coins, (row) => row.key, chest);
  }, [source, chest, now]);
  const released =
    expanded &&
    packed.rolls.find((r) => r.kind === "roll" && r.id === expanded.id);
  const rolls = packed.rolls.filter((r) => r !== released);
  const conversations = released
    ? packed.coins.concat(released.coins)
    : packed.coins;
  const rear = new Set(rolls.map((roll) => rollKey(roll.id)));
  // The newest 24 stay loose, but every coin rests on its own age plane.
  let recentUnassigned = 0;
  for (const coin of conversations) {
    if (coin.age === "aged") rear.add(coin.key);
    // Unknown dates keep a neutral finish but aren't evidence of activity.
    else if (Date.parse(coin.latestAt) <= now) recentUnassigned++;
  }
  const origin = selection?.origin;
  const assigned =
    selection?.kind === "coin" && origin
      ? projects.get(origin)?.find((row) => row.key === selection.key)
      : undefined;
  const loose =
    selection?.kind === "coin" && !origin
      ? conversations.find((c) => c.key === selection.key)
      : undefined;
  const coin = assigned ?? loose;
  const originalRoll =
    loose && released?.coins.includes(loose) ? released : undefined;
  const roll =
    selection?.kind === "roll" && rolls.find((r) => r.id === selection.key);
  const project = home.entries.find(
    (entry) => selection?.kind === "project" && selection.key === entry.id
  );
  const client = home.clients.find(
    (item) => selection?.kind === "client" && selection.key === item.id
  );
  const openChest =
    chest && packed.rolls.some((r) => r.id === chest && r.kind === "roll");
  // Refreshes can reassign a Conversation or move it into a different group.
  useEffect(() => {
    if (selection && !coin && !roll && !client && !project) setSelection(null);
    if (chest && !openChest) setChest(undefined);
    if (expanded && !released) setExpanded(undefined);
  }, [
    selection,
    coin,
    roll,
    client,
    project,
    chest,
    openChest,
    expanded,
    released
  ]);

  const find = ({ kind, key, origin }: Selection) => {
    const attribute = {
      coin: "data-coin-conversation",
      roll: "data-coin-group",
      client: "data-client",
      project: "data-coin-project"
    }[kind];
    return Array.from(
      root.current?.querySelectorAll<HTMLButtonElement>(`[${attribute}]`) ?? []
    ).find(
      (button) =>
        button.getAttribute(attribute) === key &&
        (!origin ||
          button.closest<HTMLElement>("[data-coin-field]")?.dataset
            .coinField === origin)
    );
  };
  useLayoutEffect(() => {
    if (!focus.current) return;
    find(focus.current)?.focus({ preventScroll: true });
    focus.current = null;
  }, [expanded, chest]);
  const select = (kind: Selection["kind"], key: string, origin?: string) =>
    setSelection((s) =>
      s?.kind === kind && s.key === key && s.origin === origin
        ? null
        : { kind, key, ...(origin && { origin }) }
    );
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      !selection ||
      event.defaultPrevented ||
      !event.currentTarget.contains(event.target as Node)
    )
      return;
    // Move from the selected item to its action without tabbing through every coin.
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      event.target === find(selection)
    ) {
      const action = root.current?.querySelector<HTMLButtonElement>(
        ".v1-home-inspector button:not(:disabled)"
      );
      if (action) {
        event.preventDefault();
        action.focus();
      }
      return;
    }
    if (event.key !== "Escape") return;
    event.stopPropagation();
    find(selection)?.focus({ preventScroll: true });
    setSelection(null);
  };
  const toggleChest = (id: string) => {
    focus.current = { kind: "roll", key: id };
    setChest(chest === id ? undefined : id);
    setExpanded(undefined);
    setSelection(null);
  };
  const unpack = (roll: (typeof rolls)[number]) => {
    if (roll.kind === "chest") return toggleChest(roll.id);
    const button = find({ kind: "roll", key: roll.id });
    const rect = button?.getBoundingClientRect();
    const floor = button?.closest(".v1-home-floor")?.getBoundingClientRect();
    focus.current = { kind: "coin", key: roll.coins[0]!.key };
    setExpanded({
      id: roll.id,
      x:
        rect && floor
          ? rect.left + rect.width / 2 - floor.left - floor.width / 2
          : 0,
      y: rect && floor ? floor.bottom - rect.top - rect.height / 2 : 0
    });
    setSelection(null);
  };
  const bar = (
    <div className="v1-home-inspector v1-project-ui" aria-live="polite">
      {!coin && !roll && (project || client || !openChest) && (
        <HomeOverview
          recentUnassigned={recentUnassigned}
          home={home}
          now={now}
          project={project}
          client={client}
        />
      )}
      {coin && onOpen && (
        <SelectedConversation
          key={coin.key}
          row={coin}
          origin={origin}
          preview={preview}
          onOpen={origin ? (key) => onOpen(key, origin) : onOpen}
        />
      )}
      {assigned && assigned.projectIds.length > 1 && (
        <div className="v1-home-memberships">
          {home.entries
            .filter((entry) => assigned.projectIds.includes(entry.id))
            .map((entry) => entry.name)
            .join(" · ")}
        </div>
      )}
      {roll && <RollDetails roll={roll} onUnroll={() => unpack(roll)} />}
      {(openChest || originalRoll) && (
        <div className="v1-project-roll-up">
          {openChest && chest && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => toggleChest(chest)}
            >
              Close chest
            </Button>
          )}
          {originalRoll && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                focus.current = { kind: "roll", key: originalRoll.id };
                setExpanded(undefined);
                setSelection(null);
              }}
            >
              <Layers aria-hidden="true" /> Roll up
            </Button>
          )}
        </div>
      )}
    </div>
  );
  return {
    surface: {
      ref: root,
      onKeyDown,
      onClick: (event: React.MouseEvent<HTMLElement>) => {
        if (
          selection &&
          event.currentTarget.contains(event.target as Node) &&
          !(event.target as Element).closest(
            ".v1-home-project-coin, .v1-home-floor, .v1-home-inspector, .v1-home-keycaps, .v1-home-kin, [role=dialog], [role=menu]"
          )
        )
          setSelection(null);
      }
    },
    floor: {
      projects,
      inventory: home.inventory,
      assigned,
      bar,
      rear,
      conversations,
      rolls,
      selection,
      select,
      unpack,
      onOpen,
      released,
      expanded
    }
  };
}

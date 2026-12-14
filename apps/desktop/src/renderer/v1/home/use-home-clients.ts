import { useRef } from "react";
import type { KoedServerStatus } from "../../../types.js";
import {
  homeClients,
  settlingHomeClients,
  type HomeClient
} from "./home-model.js";

// Home's AI Clients. A stand-in status, while Koed is stopped or restarting,
// keeps the last known clients settling rather than reporting them broken.
export function useHomeClients(
  status: KoedServerStatus | null,
  modelProblems: Parameters<typeof homeClients>[1]
): HomeClient[] {
  const known = useRef<HomeClient[]>([]);
  if (status?.diagnostic) return settlingHomeClients(known.current);
  const current = homeClients(status, modelProblems);
  if (status) known.current = current;
  return current;
}

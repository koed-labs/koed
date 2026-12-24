import type { DesktopUpdateResume } from "@koed-labs/server";

type Reservation = {
  id: string;
  resume: DesktopUpdateResume;
  released: boolean;
  linkedExit?: "pending" | "exited";
};

type Phase =
  | { kind: "open" }
  | { kind: "preparing"; reservation?: Reservation }
  | {
      kind: "prepared" | "release-pending" | "quitting";
      reservation: Reservation;
    }
  | { kind: "recovering"; controller: AbortController; linked: boolean }
  | { kind: "restoring"; source: boolean };

// In-process ownership only. The persistent update gate remains authoritative
// for release evidence and for recovery across Desktop launches.
export class UpdateLifecycle {
  #phase: Phase = { kind: "open" };
  get open() {
    return this.#phase.kind === "open";
  }
  get recoveringRuntime() {
    return (
      this.#phase.kind === "recovering" || this.#phase.kind === "restoring"
    );
  }
  get prepared() {
    return this.#phase.kind === "prepared";
  }
  get releasePending() {
    return this.#phase.kind === "release-pending";
  }
  get reservation() {
    return "reservation" in this.#phase ? this.#phase.reservation : undefined;
  }
  get canRelease() {
    return (
      this.#phase.kind === "preparing" || this.prepared || this.releasePending
    );
  }
  get stopAction() {
    const phase = this.#phase;
    if (phase.kind === "restoring" && phase.source) return "cancel-restore";
    if (
      (phase.kind === "recovering" && phase.linked) ||
      ((phase.kind === "preparing" || phase.kind === "release-pending") &&
        phase.reservation?.linkedExit)
    )
      return "join";
    return "ordinary";
  }
  quitDuringRecovery() {
    const phase = this.#phase;
    if (phase.kind === "recovering") phase.controller.abort();
    else if (phase.kind === "release-pending" && phase.reservation.linkedExit)
      this.#phase = { kind: "quitting", reservation: phase.reservation };
    else return false;
    return true;
  }
  prepare(reservation?: Reservation) {
    this.#phase = { kind: "preparing", reservation };
  }
  markPrepared(reservation: Reservation) {
    this.#phase = { kind: "prepared", reservation };
  }
  deferRelease(reservation: Reservation) {
    this.#phase = { kind: "release-pending", reservation };
  }
  trackLinkedExit(reservation: Reservation) {
    reservation.linkedExit = "pending";
    return () => {
      reservation.linkedExit = "exited";
      return this.releasePending && this.reservation === reservation;
    };
  }
  recover(linked: boolean) {
    const controller = new AbortController();
    this.#phase = { kind: "recovering", controller, linked };
    return controller.signal;
  }
  restore(source: boolean) {
    this.#phase = { kind: "restoring", source };
  }
  finish() {
    this.#phase = { kind: "open" };
  }
}

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DesktopUpdateApi,
  DesktopUpdateState
} from "@koed-labs/shared/desktop-update-contract";

export type DesktopUpdateController = {
  state: DesktopUpdateState | null;
  error: string | null;
  busy: boolean;
  check: () => Promise<void>;
  open: () => Promise<void>;
  download: () => Promise<void>;
  install: () => Promise<void>;
};

const actionErrors = {
  checkForUpdates: "Update status could not be checked.",
  openReleasePage: "The download could not be opened.",
  downloadUpdate: "The update download could not be started.",
  installUpdate: "Koed could not restart to install the update."
};

const checkedAtMillis = (state: DesktopUpdateState): number =>
  state.checkedAt ? Date.parse(state.checkedAt) : 0;

const unavailableState: DesktopUpdateState = {
  installedVersion: "Unknown",
  status: "disabled",
  release: null,
  checkedAt: null
};

export function useDesktopUpdate(
  api?: DesktopUpdateApi
): DesktopUpdateController {
  const [state, setState] = useState<DesktopUpdateState | null>(
    api ? null : unavailableState
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const running = useRef(false);

  useEffect(() => {
    if (!api) return;
    let active = true;
    let latestEvent: DesktopUpdateState | null = null;
    const startedAtRevision = revision.current;
    const unsubscribe = api.subscribe((next) => {
      latestEvent = next;
      revision.current += 1;
      if (active) {
        setState(next);
        setError(null);
      }
    });
    void api
      .getState()
      .then((snapshot) => {
        const isFresher = latestEvent
          ? checkedAtMillis(snapshot) > checkedAtMillis(latestEvent)
          : revision.current === startedAtRevision;
        if (active && isFresher) {
          setState(snapshot);
          setError(null);
        }
      })
      .catch(() => {
        if (active && revision.current === startedAtRevision)
          setError("Update status could not be read.");
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);

  const run = useCallback(
    async (operation: keyof typeof actionErrors) => {
      if (!api || running.current) return;
      running.current = true;
      setBusy(true);
      setError(null);
      const startedAtRevision = revision.current;
      try {
        const next = await api[operation]();
        if (revision.current === startedAtRevision) {
          revision.current += 1;
          setState(next);
          setError(null);
        }
      } catch {
        if (revision.current === startedAtRevision)
          setError(actionErrors[operation]);
      } finally {
        running.current = false;
        setBusy(false);
      }
    },
    [api]
  );

  return {
    state,
    error,
    busy,
    check: () => run("checkForUpdates"),
    open: () => run("openReleasePage"),
    download: () => run("downloadUpdate"),
    install: () => run("installUpdate")
  };
}

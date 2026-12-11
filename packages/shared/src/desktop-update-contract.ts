import { z } from "zod";

export const desktopUpdateCommandChannel = "koed:update:command";
export const desktopUpdateEventChannel = "koed:update:state";
export const desktopStableVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export const desktopUpdateRequestSchema = z
  .object({
    operation: z.enum([
      "get_state",
      "check",
      "open_release",
      "download",
      "install"
    ])
  })
  .strict();

export const desktopUpdateStateSchema = z
  .object({
    installedVersion: z.string().min(1).max(64),
    status: z.enum([
      "disabled",
      "idle",
      "checking",
      "current",
      "available",
      "error"
    ]),
    release: z
      .object({
        version: z.string().max(64).regex(desktopStableVersionPattern),
        summary: z.string().max(4_000),
        inApp: z.literal(true).optional()
      })
      .strict()
      .nullable(),
    transfer: z
      .strictObject({
        phase: z.enum([
          "downloading",
          "ready",
          "installing",
          "restart_required",
          "failed",
          "blocked"
        ]),
        percent: z.number().int().min(0).max(100),
        message: z.string().min(1).max(400).optional()
      })
      .optional(),
    checkedAt: z
      .string()
      .length(24)
      .pipe(z.iso.datetime({ precision: 3 }))
      .nullable()
  })
  .strict()
  .refine(
    (state) =>
      !state.transfer || (state.status === "available" && state.release?.inApp)
  )
  .refine((state) => state.status !== "available" || state.release !== null)
  .refine(
    (state) =>
      !["disabled", "idle", "current"].includes(state.status) ||
      state.release === null
  );

export type DesktopUpdateState = z.infer<typeof desktopUpdateStateSchema>;
export type DesktopUpdateRequest = z.infer<typeof desktopUpdateRequestSchema>;

export interface DesktopUpdateApi {
  getState(): Promise<DesktopUpdateState>;
  checkForUpdates(): Promise<DesktopUpdateState>;
  openReleasePage(): Promise<DesktopUpdateState>;
  downloadUpdate(): Promise<DesktopUpdateState>;
  installUpdate(): Promise<DesktopUpdateState>;
  subscribe(listener: (state: DesktopUpdateState) => void): () => void;
}

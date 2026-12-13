import { app } from "electron";
import { mkdirSync } from "node:fs";

// The parent owns the profile and can remove it once Chromium releases it.
export const validationProfile = (scratch) => {
  const profile = app.commandLine.getSwitchValue("user-data-dir");
  if (!profile)
    throw new Error("Use the Desktop test:browser scripts to run validation.");
  mkdirSync(scratch, { recursive: true });
  return profile;
};

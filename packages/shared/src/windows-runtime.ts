// Services use only operations registered by the process that opened the home.
export {
  assertWindowsAntigravityProfile,
  readWindowsRuntimeRegistration,
  windowsInitdbPasswordFile,
  withWindowsLocalServiceSecrets
} from "./windows-file-state-provider-internal.js";
export { writeDeviceIdentityState } from "./device-identity.js";

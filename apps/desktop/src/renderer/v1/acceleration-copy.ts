export function accelerationErrorMessage(message: string | null | undefined) {
  if (!message) return null;
  if (
    message.includes(
      "Stale or unreadable locks require stopped-runtime Operator recovery."
    )
  )
    return "Koed couldn’t stop safely; restart services and try again.";
  return message;
}

export const accelerationSize = (bytes: number) =>
  `${Math.ceil(bytes / 1_048_576).toLocaleString()} MiB`;

export function accelerationDiskRequirement({
  requiredFreeBytes,
  availableFreeBytes
}: {
  requiredFreeBytes: number | null;
  availableFreeBytes?: number | null;
}) {
  if (requiredFreeBytes === null) return "Disk requirement unavailable";
  const insufficient =
    availableFreeBytes != null && availableFreeBytes < requiredFreeBytes;
  return `Requires ${accelerationSize(requiredFreeBytes)} free${insufficient ? " · Not enough space available" : ""}`;
}

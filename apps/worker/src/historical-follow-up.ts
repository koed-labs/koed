// One committed page may be in dispatch while the next page projects.
// Observe a rejection immediately, then surface it to the next join.
export const createHistoricalFollowUp = () => {
  let pending: Promise<void> | undefined;
  const finish = async () => {
    const task = pending;
    if (!task) return;
    try {
      await task;
    } finally {
      if (pending === task) pending = undefined;
    }
  };
  return {
    finish,
    get active() {
      return pending !== undefined;
    },
    // Wait for the previous task, then start this one. Join with finish().
    async startAfterPrevious(work: () => Promise<void>) {
      await finish();
      pending = work();
      void pending.catch(() => undefined);
    }
  };
};

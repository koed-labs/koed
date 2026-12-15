// Wait for menus and theme transitions, but not looping Kin animations.
export const settlePresentation = (evaluate) =>
  evaluate(`(async () => {
    await document.fonts.ready;
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    const transitions = document.getAnimations().filter(animation =>
      animation.playState === "running" &&
      Number.isFinite(animation.effect?.getComputedTiming().endTime)
    );
    await Promise.allSettled(transitions.map(animation => animation.finished));
    await frame();
    await frame();
  })()`);

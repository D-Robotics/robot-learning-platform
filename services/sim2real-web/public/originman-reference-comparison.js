// Round only the rendered angles. Percentages and gates use the original radians.
globalThis.originmanErrorAngle = radians => (radians * 180 / Math.PI).toFixed(4) + '°';

// Both the workbench and the standalone result page compare the trained
// candidate with the same baseline. A fallback video shows the baseline.
globalThis.originmanReferenceComparison = function originmanReferenceComparison(run) {
  const ref = run?.metrics?.originmanReference;
  const steps = run?.metrics?.trainingSteps ?? run?.training?.originmanReferenceSummary?.trainingSteps ??
    run?.training?.originmanReference?.trainingSteps;
  const quick = Number.isFinite(steps) && steps > 0 && steps <= 32_768;
  const selected = ref?.policySelection === 'ppo';
  const baseline = ref?.zeroResidualRmseRad;
  const candidate = ref?.ppoTrackingRmseRad ?? (selected ? ref.trackingRmseRad : undefined);
  const frames = ref?.ppoFramesEvaluated ?? (selected ? ref.framesEvaluated : undefined);
  const comparable = Number.isSafeInteger(ref?.framesExpected) && ref.framesExpected > 0 &&
    ref.zeroResidualFramesEvaluated === ref.framesExpected && frames === ref.framesExpected &&
    Number.isFinite(baseline) && baseline > 0 && Number.isFinite(candidate) && candidate >= 0 &&
    ref.ppoStabilityPassed !== false;
  return { steps, quick, baseline, candidate, gain: comparable ? (1 - candidate / baseline) * 100 : null };
};

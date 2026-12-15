// Revisions keep the original id so that route stops and earlier questions continue to point to the claim.
export function activeSteps(log) {
  const steps = new Map();
  for (const item of log) {
    if (item.kind === 'revise') steps.set(item.step.id, item.step);
    else if (item.kind === 'retract') steps.delete(item.target);
    else steps.set(item.id, item);
  }
  return [...steps.values()];
}

// CPU time of `work`, which a busy machine does not inflate the way it inflates wall-clock time.
export const cpuMillisOf = (work) => {
  const before = process.cpuUsage();
  work();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
};

// What a measurement costs at best. A pause that the process did not cause (a garbage collection, a descheduled CI
// vCPU) only adds to a sample, so one sample under `limit` shows that the work fits it, while a super-linear pattern
// costs far more than `limit` in every sample. The samples stop at the first one that fits.
export const cheapestCpuMillis = (measure, limit, samples = 3) => {
  let cheapest = Infinity;
  for (let sample = 0; sample < samples && cheapest > limit; sample++) cheapest = Math.min(cheapest, measure());
  return cheapest;
};

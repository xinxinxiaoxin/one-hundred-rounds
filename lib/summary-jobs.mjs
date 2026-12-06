export function createSummaryJobs() {
  const jobs = new Map();
  return {
    async wait(key, makeSummary, signal) {
      let job = jobs.get(key);
      if (!job) {
        if (jobs.size >= 512) {
          for (const [oldKey, oldJob] of jobs) {
            if (oldJob.done) jobs.delete(oldKey);
          }
        }
        job = { done: false };
        job.promise = Promise.resolve().then(makeSummary).then(
          summary => { job.result = { summary }; },
          error => { job.result = { error: error.message }; },
        ).then(() => { job.done = true; });
        jobs.set(key, job);
      }
      if (!job.done && !signal.aborted) {
        let aborted;
        const cancelled = new Promise(resolve => {
          aborted = resolve;
          signal.addEventListener('abort', aborted, { once: true });
        });
        await Promise.race([job.promise, cancelled]);
        signal.removeEventListener('abort', aborted);
      }
      if (!job.done) return { pending: true };
      jobs.delete(key);
      return job.result;
    },
  };
}

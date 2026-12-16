// `node stand-in-watcher.mjs OWNER GROUP`, started by stand-in-guard.mjs: it kills process group GROUP once process OWNER,
// the test, is gone, and ends with the group. SIGKILL ends a stopped process too, which SIGTERM would not until SIGCONT.
const [owner, group] = process.argv.slice(2).map(Number);

const exists = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    // EPERM: a process with the ID exists, but not ours; for a group, macOS also answers it while the group holds only its
    // leader, exited and not yet reaped.
    if (error.code === 'EPERM') return true;
    throw error;
  }
};

const timer = setInterval(() => {
  if (!exists(-group)) {
    clearInterval(timer);
    return;
  }
  if (exists(owner)) return;
  clearInterval(timer);
  try {
    process.kill(-group, 'SIGKILL');
  } catch (error) {
    // Either refusal means that nothing is left to end: ESRCH, the group is gone; EPERM, it holds only an exited leader.
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}, 100);

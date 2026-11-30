import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Filesystem coordination only: a retained claim confers no process ownership. */
export function openOwnedClaimJournal(options: {
  journal: string; state: string; nonce: string;
  fileMismatch: () => Error;
  validateInitial: (bytes: string) => void;
  claimFailure: (cause: unknown) => Error;
  claimMismatch: () => Error;
  journalFailure?: (cause: unknown) => Error;
}) {
  const checkFile = (path: string) => {
    const st = lstatSync(path);
    if (!st.isFile() || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid())) throw options.fileMismatch();
    return st;
  };
  let journalStat = checkFile(options.journal);
  let saved = readFileSync(options.journal, "utf8");
  options.validateInitial(saved);
  const lock = join(options.state, "start.lock");
  let lockStat: ReturnType<typeof lstatSync> | undefined;
  let claimAttempted = false;
  let sequence = 0;
  function claim() {
    if (claimAttempted) throw options.claimFailure(new Error("Claim already attempted"));
    claimAttempted = true;
    try { writeFileSync(lock, options.nonce, { flag: "wx", mode: 0o600 }); }
    catch (cause) { throw options.claimFailure(cause); }
    lockStat = checkFile(lock);
  }
  function checkClaim() {
    if (!lockStat) throw options.claimMismatch();
    const current = checkFile(lock);
    if (current.dev !== lockStat.dev || current.ino !== lockStat.ino || readFileSync(lock, "utf8") !== options.nonce) throw options.claimMismatch();
  }
  function checkJournal() {
    const current = checkFile(options.journal);
    if (current.dev !== journalStat.dev || current.ino !== journalStat.ino || readFileSync(options.journal, "utf8") !== saved) throw new Error("Journal identity mismatch");
  }
  function persist(makeNext: () => string) {
    checkClaim();
    try { checkJournal(); }
    catch (cause) { throw options.journalFailure ? options.journalFailure(cause) : cause; }
    const next = makeNext();
    const tmp = join(options.state, `journal.${++sequence}.tmp`);
    writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
    renameSync(tmp, options.journal); saved = next; journalStat = checkFile(options.journal);
  }
  return { claim, checkClaim, checkJournal, persist };
}

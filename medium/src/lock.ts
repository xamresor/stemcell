// One process at a time, by a file.
//
// The system itself holds the lock, for as long as the process lives. A file with the number of a process in it was
// not enough: numbers are used again, and in a jail (cell/src/sandbox.ts) a process counts from 1. The file stays when
// the lock is given back. Whoever deleted it could delete the one that somebody else has just locked.
import { truncateSync } from "node:fs";
import { BUSY, openDatabase, sqliteCode } from "./sqlite.js";

const CANNOT_OPEN = 14;
const NOT_A_DATABASE = 26;

/** Gives back how to let go of it. Undefined: somebody else holds it, and still did after `waitMs`. */
export function takeLock(path: string, waitMs = 0): (() => void) | undefined {
  for (let emptied = false; ; emptied = true) {
    const db = openDatabase(path);
    try {
      db.exec(`PRAGMA busy_timeout = ${waitMs}; PRAGMA journal_mode = OFF; BEGIN EXCLUSIVE`);
      return () => db.close();
    } catch (e) {
      db.close();
      if (sqliteCode(e) === BUSY) return undefined;
      if (emptied || sqliteCode(e) !== NOT_A_DATABASE) throw e;
      truncateSync(path); // an older release wrote the number of a process into it
    }
  }
}

/** Does a process hold it, this one or another? Asking takes nothing from anybody. */
export function isLocked(path: string): boolean {
  let db;
  try {
    db = openDatabase(path, { readOnly: true });
    db.prepare("SELECT 1 FROM sqlite_master").get();
    return false;
  } catch (e) {
    if (sqliteCode(e) === BUSY) return true;
    if (sqliteCode(e) === CANNOT_OPEN || sqliteCode(e) === NOT_A_DATABASE) return false;
    throw e;
  } finally {
    db?.close();
  }
}

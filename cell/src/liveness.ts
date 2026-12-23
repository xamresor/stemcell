// Is this copy alive, and is it actually WORKING?
//
// The gap this closes, in the words it was found in: a dead copy does not come back, and the only thing
// that saves the work is the lease. That is true and it is not supervision — it is the queue quietly
// covering for a process nobody is watching. Three different things were missing and they need
// different answers:
//
//   1. a copy that CRASHED          → systemd restarts it… if the unit says `Restart=always`. It said
//                                      `on-failure`, so a copy that exited 0 for any reason stayed dead.
//   2. a copy that HUNG             → alive, holding nothing, doing nothing. systemd sees a running
//                                      process and is perfectly happy. Nothing notices, ever.
//   3. a copy nobody ENABLED        → no unit, no supervision, and no way to tell it apart from a copy
//                                      that is meant not to exist.
//
// This file answers 2 and 3 by making liveness a FACT ON DISK rather than an inference. Every long-lived
// process writes a heartbeat; `stem-cell supervise` reads them and says who has gone quiet; `/_metrics`
// exports the age so a monitoring system sees it without anybody typing a command.
//
// **Why not sd_notify and WatchdogSec.** That is the right mechanism on paper — systemd kills and
// restarts a process that stops pinging — and it does not fit here. Node has no unix DATAGRAM socket, so
// the ping would mean spawning `systemd-notify` every twenty seconds, which additionally needs
// `NotifyAccess=all` because the datagram then comes from a child. A file the process already has open,
// plus a timer that reads it, buys the same detection without a subprocess per beat and works on a
// machine with no systemd at all. If a real watchdog is ever wanted, this is what it would be built on.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLocked, takeLock } from "@stem-cell/medium";

export interface Heartbeat {
  /** `<cell>:<copy>`, or a plain name for the door and the console */
  id: string;
  /** its number where it runs. In a jail it counts from 1, so nobody outside can find the process by it */
  pid: number;
  /** it holds the lock beside this file for as long as it lives. Older releases had only the number */
  lock?: true;
  startedAt: string;
  beatAt: string;
  /** what this process is for, so a report can be read without a manifest in the other hand */
  role: "cell" | "door" | "view" | "partner" | "console" | "pump";
  /** how often it promises to beat; a reader compares an age against this rather than a guess */
  everyMs: number;
  /** work settled since it started — a copy that is alive and has moved nothing is a different problem */
  handled?: number;
  /** it has taken a message and is running it: the loop is not turning, and that is what it should look like */
  busy?: boolean;
}

export const heartbeatDir = (instanceRoot: string): string => join(instanceRoot, "out", "heartbeat");

/** A file name is not a place to put a colon on every filesystem, and `:` is how a copy is spelled. */
const fileFor = (instanceRoot: string, id: string, ending = "json"): string => join(heartbeatDir(instanceRoot), `${id.replace(/[^A-Za-z0-9_.-]/g, "_")}.${ending}`);

/** Is the process behind this heartbeat still there? */
const isThere = (instanceRoot: string, b: Heartbeat): boolean => (b.lock ? isLocked(fileFor(instanceRoot, b.id, "lock")) : pidAlive(b.pid));

/**
 * The heartbeat one process keeps.
 *
 * `beat()` is called from the work loop rather than from a timer on purpose. A timer would keep beating
 * while the loop is wedged, which is precisely the failure this is here to catch — the process would go
 * on insisting it was fine. The beat has to be a side effect of doing the work.
 */
export class Liveness {
  private readonly path: string;
  private readonly lockPath: string;
  private letGo: (() => void) | undefined;
  private readonly startedAt: string;
  private handled = 0;
  private lastWrite = 0;
  private isBusy = false;

  constructor(
    private readonly instanceRoot: string,
    private readonly id: string,
    private readonly role: Heartbeat["role"],
    private readonly everyMs = 15_000,
    private readonly now: () => number = Date.now,
  ) {
    this.path = fileFor(instanceRoot, id);
    this.lockPath = fileFor(instanceRoot, id, "lock");
    this.startedAt = new Date(this.now()).toISOString();
    mkdirSync(heartbeatDir(instanceRoot), { recursive: true });
    // whoever asks about this copy at this very moment holds the lock for an instant
    this.letGo = takeLock(this.lockPath, 500);
    this.write();
  }

  /** Call on every pass of the work loop, busy or idle. `done` is work settled on this pass. */
  beat(done = 0): void {
    this.handled += done;
    // Writing on every pass of an idle loop is a write every two seconds forever; a beat is only news
    // once per interval. Work is always news, so it writes immediately.
    if (done > 0 || this.isBusy || this.now() - this.lastWrite >= this.everyMs) this.write();
  }

  /**
   * Call when a message has been taken. One model call can last three minutes, and without this the copy
   * doing it looked hung after forty-five seconds: `supervise` reported it to a person once a minute.
   */
  busy(): void {
    this.write(true);
  }

  private write(busy = false): void {
    this.isBusy = busy;
    // a second process under the same name takes over when the first one ends
    this.letGo ??= takeLock(this.lockPath);
    const beat: Heartbeat = {
      id: this.id,
      pid: process.pid,
      lock: true,
      startedAt: this.startedAt,
      beatAt: new Date(this.now()).toISOString(),
      role: this.role,
      everyMs: this.everyMs,
      handled: this.handled,
      ...(busy ? { busy } : {}),
    };
    try {
      writeFileSync(this.path, JSON.stringify(beat));
      this.lastWrite = this.now();
    } catch {
      // A heartbeat that cannot be written must never take down the process it is describing. The
      // supervisor will report this copy as silent, which is the correct thing for it to conclude.
    }
  }

  /** A clean stop removes the file: a copy that was asked to leave is not a copy that went quiet. */
  stop(): void {
    try {
      rmSync(this.path, { force: true });
    } catch {
      /* the supervisor tolerates a stale file; it does not tolerate a crash on the way out */
    }
    this.letGo?.();
    this.letGo = undefined;
  }
}

export function readHeartbeats(instanceRoot: string): Heartbeat[] {
  let files: string[];
  try {
    files = readdirSync(heartbeatDir(instanceRoot)).filter((f) => f.endsWith(".json"));
  } catch {
    return []; // no directory means nothing has ever run here, which is an answer
  }
  const out: Heartbeat[] = [];
  for (const f of files) {
    try {
      out.push(JSON.parse(readFileSync(join(heartbeatDir(instanceRoot), f), "utf8")) as Heartbeat);
    } catch {
      /* a half-written beat is a next-tick problem, not a dead copy */
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export type Liveliness = "alive" | "silent" | "gone";

export interface CopyStatus {
  id: string;
  role: Heartbeat["role"];
  ageMs: number;
  state: Liveliness;
  /** the unit that would bring this back, when the id is shaped like one */
  unit?: string;
  detail: string;
}

/** How many missed beats before a copy is called silent. Two is a beat lost to a slow disk; three is a fact. */
export const MISSED_BEATS = 3;

/** How long one message may take before the copy running it is called silent too. The lease stops there as well. */
export const BUSY_LIMIT_MS = 30 * 60_000;

/**
 * Judge every heartbeat this instance has left behind.
 *
 * `gone` and `silent` are deliberately different words. **Gone** means the process is not there any
 * more: the copy died and left its file behind, and the fix is to start it. **Silent** means the process
 * is still running and has not beaten — it is hung, and starting another one would give you two. Only a
 * human, or a restart, resolves that, and calling both of them "dead" would hide the distinction that
 * decides what to do.
 */
export function judgeCopies(beats: Heartbeat[], nowMs: number, there: (beat: Heartbeat) => boolean): CopyStatus[] {
  return beats.map((b) => {
    const ageMs = nowMs - Date.parse(b.beatAt);
    const late = ageMs > (b.busy ? BUSY_LIMIT_MS : b.everyMs * MISSED_BEATS);
    const running = there(b);
    const unit = b.role === "cell" ? `stem-cell-cell@${b.id}` : `stem-cell-${b.role}`;
    const state: Liveliness = !running ? "gone" : late ? "silent" : "alive";
    const detail =
      state === "gone"
        ? "it is not running any more — it died and left its heartbeat behind"
        : state === "silent"
          ? `it is alive but has not beaten for ${Math.round(ageMs / 1000)}s (${b.busy ? "it was running a message" : `promises every ${Math.round(b.everyMs / 1000)}s`}) — hung, not dead`
          : `beating, ${Math.round(ageMs / 1000)}s ago${b.role === "cell" ? `, ${b.handled ?? 0} settled` : ""} since ${b.startedAt}`;
    return { id: b.id, role: b.role, ageMs, state, ...(unit ? { unit } : {}), detail };
  });
}

/** Every long-lived process of this instance, and how it is. */
export const copiesOf = (instanceRoot: string, nowMs = Date.now()): CopyStatus[] => judgeCopies(readHeartbeats(instanceRoot), nowMs, (b) => isThere(instanceRoot, b));

/** Signal 0 asks the kernel "does this pid exist and may I signal it" without sending anything. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists and belongs to somebody else — which, for this question, is alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

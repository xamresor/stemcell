// A bell between processes: whoever puts a message into the queue rings, and whoever sleeps beside it wakes up.
//
// WHY A FILE. The queue is a file that many processes open, some of them in a jail where only `out/` is shared. The kernel
// tells about a touched file at once and for nothing, and a socket would need somebody who holds it. The database itself
// is no bell: a question to it may write as well, and a sleeper that asks would wake itself for ever.
import { closeSync, openSync, utimesSync, watch } from "node:fs";

/** Where the kernel gives no more watches, a sleeper comes and looks this often. */
const LOOK_EVERY_MS = 1000;

export class Bell {
  constructor(private readonly path: string) {
    closeSync(openSync(path, "a"));
  }

  /** The message is safe in the queue already, so a bell that is broken must not undo that. */
  ring(): void {
    try {
      const now = new Date();
      utimesSync(this.path, now, now);
    } catch {
      /* a sleeper also wakes by itself now and then */
    }
  }

  onRing(wake: () => void): () => void {
    let looking: NodeJS.Timeout | undefined;
    const look = (): void => void (looking ??= setInterval(wake, LOOK_EVERY_MS));
    try {
      const ear = watch(this.path, () => wake()).on("error", look);
      return () => {
        ear.close();
        clearInterval(looking);
      };
    } catch {
      look();
      return () => clearInterval(looking);
    }
  }
}

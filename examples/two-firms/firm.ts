// One firm: a machine with its own workers, its key and its door (examples/machine.ts), and the papers that it holds.
import { join } from "node:path";
import { Shelf } from "../../genome/partner-gateway/steps/shelf.js";
import { Machine } from "../machine.js";

export class Firm extends Machine {
  constructor(name: string, dir: string, workers: string[], show: (line: string) => void) {
    super(name, dir, workers.map((w) => join(import.meta.dirname, "genome", w)), show);
  }

  /** both sides of every paper, as they are kept here */
  get papers(): ReturnType<Shelf["all"]> {
    return new Shelf(join(this.dir, "out", "cells", "partner-gateway")).all();
  }
}

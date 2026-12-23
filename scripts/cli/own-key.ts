// The key by which other machines know this one (cell/src/identity.ts). It is made when something has to be signed for the
// first time, and lies in the instance's .env with every other secret, so a copy and a move take it along.
import { newSecret } from "../../cell/src/identity.js";
import { ENV_FILE, GIVEN_ENV } from "./context.js";
import { putIntoEnv } from "./env-file.js";

export function ownSecret(): string {
  const had = process.env.STEM_CELL_KEY ?? GIVEN_ENV.STEM_CELL_KEY;
  if (had) return had;
  const secret = newSecret();
  putIntoEnv(ENV_FILE, "STEM_CELL_KEY", secret);
  return (process.env.STEM_CELL_KEY = secret);
}

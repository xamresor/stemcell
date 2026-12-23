// A file that opens with its password only. The copy of an instance holds its passwords and other people's letters, and
// it is made to lie on somebody else's disk.
//
// One line that says what it is, 16 bytes of salt, 12 that are used once, the content in AES-256-GCM, and 16 bytes that
// prove it whole. The key is made of the password by scrypt: 128 MB of memory and a third of a second for every guess.
import { createCipheriv, createDecipheriv, randomBytes, scrypt, type BinaryLike, type ScryptOptions } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const HEAD = Buffer.from("stem-cell copy 1\n");
const [SALT, ONCE, PROOF] = [16, 12, 16];
const BEFORE = HEAD.length + SALT + ONCE;

const makeKey = promisify<BinaryLike, BinaryLike, number, ScryptOptions, Buffer>(scrypt);
const keyOf = (password: string, salt: Buffer): Promise<Buffer> => makeKey(password.normalize("NFKC"), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 });

/** Refuses to write over a file that is there. Only its owner can read it. */
export async function seal(path: string, password: string, content: Readable): Promise<void> {
  const [salt, once] = [randomBytes(SALT), randomBytes(ONCE)];
  const cipher = createCipheriv("aes-256-gcm", await keyOf(password, salt), once).setAAD(HEAD);
  const file = createWriteStream(path, { flags: "wx", mode: 0o600 });
  file.write(Buffer.concat([HEAD, salt, once]));
  await pipeline(content, cipher, file, { end: false });
  await new Promise<void>((done, failed) => file.once("error", failed).end(cipher.getAuthTag(), done));
}

/** Proves it from the first byte to the last, and only then gives back how to read what is in it. */
export async function unseal(path: string, password: string): Promise<(to: Writable) => Promise<void>> {
  const file = await open(path);
  const { size } = await file.stat();
  const [first, last] = [Buffer.alloc(BEFORE), Buffer.alloc(PROOF)];
  await file.read(first, 0, BEFORE, 0);
  if (size < BEFORE + PROOF || !first.subarray(0, HEAD.length).equals(HEAD)) {
    await file.close();
    throw new Error(`${path} is not a copy that stem-cell has made`);
  }
  await file.read(last, 0, PROOF, size - PROOF);
  await file.close();
  const key = await keyOf(password, first.subarray(HEAD.length, HEAD.length + SALT));
  const read = (to: Writable): Promise<void> =>
    pipeline(
      size === BEFORE + PROOF ? createReadStream("/dev/null") : createReadStream(path, { start: BEFORE, end: size - PROOF - 1 }),
      createDecipheriv("aes-256-gcm", key, first.subarray(-ONCE)).setAAD(HEAD).setAuthTag(last),
      to,
    );
  try {
    await read(new Writable({ write: (_chunk, _encoding, done) => done() }));
  } catch {
    throw new Error(`${path} does not open: either this is not its password, or the file is damaged`);
  }
  return read;
}

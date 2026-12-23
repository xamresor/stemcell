// Who this machine is to other machines: one key pair, ed25519.
//
// The secret half is one line in the instance's `.env` (STEM_CELL_KEY), where every secret lies. The public half goes out
// with whatever this machine signs: a skill (skill.ts), a letter to a partner (parcel.ts). A signature says that the same
// machine wrote it as last time, and that nobody has changed it since. Who stands behind the key it cannot say. That is
// what the fingerprint is for: sixteen characters that two people compare on the phone, once.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

/** The 32 bytes of a key, in the letters that a URL, a mail and an `.env` leave alone. */
const KEY = /^[A-Za-z0-9_-]{43}$/;

/** What stands before the 32 bytes of a secret key in PKCS #8 (RFC 8410). */
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

const secretKey = (secret: string): KeyObject => {
  if (!KEY.test(secret)) throw new Error("STEM_CELL_KEY is not a key of this kind: it has 43 letters, digits, - and _");
  return createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(secret, "base64url")]), format: "der", type: "pkcs8" });
};

export const newSecret = (): string => generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;

export const publicKeyOf = (secret: string): string => createPublicKey(secretKey(secret)).export({ format: "jwk" }).x!;

/** "3f2a-91bc-0d4e-77aa" */
export const fingerprintOf = (key: string): string => createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex").slice(0, 16).match(/.{4}/g)!.join("-");

export const signText = (secret: string, text: string): string => sign(null, Buffer.from(text), secretKey(secret)).toString("base64url");

export function signedBy(key: string, text: string, signature: string): boolean {
  if (!KEY.test(key)) return false;
  try {
    return verify(null, Buffer.from(text), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" }), Buffer.from(signature, "base64url"));
  } catch {
    return false; // 32 bytes that are no point of the curve
  }
}

import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, JsonError, type JsonValue, type Sha256Digest } from "./json";

const encoder = new TextEncoder();
const HEX_BYTES = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);

/** Hash canonical JSON in an explicit domain separated by a NUL byte. */
export function hashJson(
  domain: string,
  value: JsonValue,
): Sha256Digest {
  if (!domain.trim() || domain.includes("\0")) {
    throw new JsonError(
      "HASH_INVALID_DOMAIN",
      "domain",
      "hash domain must be non-empty and cannot contain NUL",
    );
  }
  const bytes = encoder.encode(`${domain}\0${canonicalJson(value)}`);
  const digest = nobleSha256(bytes);
  let hex = "sha256:";
  for (let i = 0; i < digest.length; i += 1) {
    hex += HEX_BYTES[digest[i]!];
  }
  return hex as Sha256Digest;
}

/** Generic canonical-JSON hash; Boundary protocol identities use explicit domains. */
export function sha256(value: JsonValue): Sha256Digest {
  return hashJson("canonical-json/v1", value);
}

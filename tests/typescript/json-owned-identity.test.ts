import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  cloneJson,
  hashJson,
  normalizeJson,
  type JsonObject,
  type JsonValue,
} from "../../packages/core/program/index";
import { isOwnedJson } from "../../packages/core/program/json";

// Canonical text and SHA-256 digests produced by the walker before owned
// values moved from per-node WeakSet/WeakMap registration to a private brand
// (generated from the previous json.ts). Digests are identity: never edit these.
const GOLDEN: Record<string, readonly [string, string]> = {
  plain: ["{\"a\":\"quote\\\"\\\\\\n\\t\\u0001\",\"big\":123456789012345680000,\"m\":0,\"z\":[{\"x\":[null,false],\"y\":1}]}", "sha256:8035957a53ad830a038ee2dad88cfaba5519f37c9ac4ed0d45dd9eff3036e930"],
  owned: ["{\"a\":{\"z\":true,\"é\":\"😀\",\"\":null},\"b\":[1,0,2.5e-7,1e+21]}", "sha256:8fd5ad6f5a11d624ce32a3bdcf3d63472b2c17a41c7886ceffcb1a5da9925ab3"],
  ownedClone: ["{\"a\":{\"z\":true,\"é\":\"😀\",\"\":null},\"b\":[1,0,2.5e-7,1e+21]}", "sha256:8fd5ad6f5a11d624ce32a3bdcf3d63472b2c17a41c7886ceffcb1a5da9925ab3"],
  intKeys: ["{\"10\":\"ten\",\"2\":\"two\",\"a\":0,\"b\":{\"01\":{},\"1\":[]}}", "sha256:21202a964be449a405425d9ffba667b0f6f7b4a141bdc9ba328267e6a6c2b777"],
  intKeysClone: ["{\"10\":\"ten\",\"2\":\"two\",\"a\":0,\"b\":{\"01\":{},\"1\":[]}}", "sha256:21202a964be449a405425d9ffba667b0f6f7b4a141bdc9ba328267e6a6c2b777"],
  ownedProto: ["{\"__proto__\":{\"safe\":[\"x\"]},\"n\":1}", "sha256:f5ffd5d3f1bab81e4e0bf338b6dbd03b5a5ca6da83e1b0f85d491d0120973078"],
  mixed: ["{\"changes\":{\"child\":{\"z\":true,\"é\":\"😀\",\"\":null},\"doc\":{\"a\":{\"z\":true,\"é\":\"😀\",\"\":null},\"b\":[1,0,2.5e-7,1e+21]},\"keys\":{\"10\":\"ten\",\"2\":\"two\",\"a\":0,\"b\":{\"01\":{},\"1\":[]}}},\"list\":[{\"a\":{\"z\":true,\"é\":\"😀\",\"\":null},\"b\":[1,0,2.5e-7,1e+21]},{\"plain\":[{\"10\":\"ten\",\"2\":\"two\",\"a\":0,\"b\":{\"01\":{},\"1\":[]}}]}],\"meta\":{\"at\":\"2026-11-09\",\"rev\":3}}", "sha256:fad7abe3d8e7c11256b35039202a55169d6841148a815a921d998aeba202732d"],
  mixedInsideOwned: ["{\"wrap\":[{\"doc\":{\"a\":{\"z\":true,\"é\":\"😀\",\"\":null},\"b\":[1,0,2.5e-7,1e+21]}},{\"__proto__\":{\"safe\":[\"x\"]},\"n\":1}]}", "sha256:bc61ff200e4a035eb70ede0df82cc7b5407fec3c927a3e008dc58db492cebdcd"],
  emptyThings: ["{\"a\":[],\"deep\":[[[]],[{}]],\"o\":{},\"s\":\"\"}", "sha256:2738bb0991a63ec7a3a19a957e886e5ee5eb3cc13af5f5491166abc7a3d12426"],
};

function vectors(): Record<string, unknown> {
  const owned = normalizeJson({ b: [1, -0, 2.5e-7, 1e21], a: { "é": "\u{1F600}", "": null, z: true } }) as JsonObject;
  const intKeys = normalizeJson({ "10": "ten", "2": "two", b: { "1": [], "01": {} }, a: 0 });
  const protoKey = Object.create(null) as Record<string, unknown>;
  protoKey.__proto__ = { safe: ["x"] };
  protoKey.n = 1;
  const ownedProto = normalizeJson(protoKey);
  return {
    plain: { z: [{ y: 1, x: [null, false] }], a: "quote\"\\\n\t\u0001", m: -0, big: 123456789012345680000 },
    owned,
    ownedClone: cloneJson(owned),
    intKeys,
    intKeysClone: cloneJson(intKeys),
    ownedProto,
    mixed: { meta: { rev: 3, at: "2026-11-09" }, changes: { doc: owned, keys: intKeys, child: owned.a }, list: [owned, { plain: [intKeys] }] },
    mixedInsideOwned: normalizeJson({ wrap: [{ doc: owned }, ownedProto] }),
    emptyThings: { o: {}, a: [], s: "", deep: [[[]], [{}]] },
  };
}

// An independent canonical form: UTF-8 byte key order, -0 folded to 0.
const encoder = new TextEncoder();
function utf8Order(left: string, right: string): number {
  const a = encoder.encode(left), b = encoder.encode(right);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}
function oracle(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (Array.isArray(value)) return `[${value.map(oracle).join(",")}]`;
  return `{${Object.keys(value).sort(utf8Order)
    .map((key) => `${JSON.stringify(key)}:${oracle((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

function randomTrees(count: number): unknown[] {
  let seed = 11;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const keys = ["a", "b", "z", "10", "2", "0", "01", "__proto__", "é", "", "\u{1F600}", "toJSON", ""];
  const pool: JsonValue[] = [];
  const tree = (depth: number): unknown => {
    const pick = random();
    if (depth === 0 || pick < 0.3) {
      if (pick < 0.1) return null;
      if (pick < 0.15) return -0;
      if (pick < 0.2) return random() < 0.5;
      if (pick < 0.25) return (random() - 0.5) * 1e9;
      return keys[Math.floor(random() * keys.length)]!;
    }
    if (pick < 0.4 && pool.length > 0) return pool[Math.floor(random() * pool.length)];
    if (pick < 0.65) return Array.from({ length: Math.floor(random() * 4) }, () => tree(depth - 1));
    const object: Record<string, unknown> = random() < 0.2 ? Object.create(null) : {};
    for (let index = Math.floor(random() * 5); index > 0; index--) {
      Object.defineProperty(object, keys[Math.floor(random() * keys.length)]!, {
        value: tree(depth - 1), enumerable: true, configurable: true, writable: true,
      });
    }
    return object;
  };
  return Array.from({ length: count }, () => {
    const value = tree(5);
    if (pool.length < 40) pool.push(normalizeJson(value));
    return value;
  });
}

function expectDeeplyOwned(value: JsonValue): void {
  if (value === null || typeof value !== "object") return;
  expect(isOwnedJson(value)).toBe(true);
  expect(Object.isFrozen(value)).toBe(true);
  expect(Reflect.ownKeys(value)).toEqual(
    Array.isArray(value) ? [...Object.keys(value), "length"] : Object.keys(value),
  );
  for (const child of Object.values(value)) expectDeeplyOwned(child as JsonValue);
}

describe("owned JSON identity is unchanged by the ownership representation", () => {
  it("keeps canonical text and digests byte-identical to the previous walker", async () => {
    const inputs = vectors();
    expect(Object.keys(inputs)).toEqual(Object.keys(GOLDEN));
    for (const [name, value] of Object.entries(inputs)) {
      const [text, digest] = GOLDEN[name]!;
      expect(canonicalJson(value as JsonValue), name).toBe(text);
      expect(canonicalJson(normalizeJson(value)), name).toBe(text);
      expect(await hashJson("boundary-test/v1", value as JsonValue), name).toBe(digest);
    }
  });

  it("matches an independent canonical form for mixed owned and plain trees", async () => {
    for (const value of randomTrees(400)) {
      const expected = oracle(value);
      const owned = normalizeJson(value);
      expect(canonicalJson(value as JsonValue)).toBe(expected);
      expect(canonicalJson(owned)).toBe(expected);
      expect(canonicalJson(cloneJson(owned))).toBe(expected);
      expect(canonicalJson({ wrapper: [owned, value] } as JsonValue))
        .toBe(`{"wrapper":[${expected},${expected}]}`);
      expect(await hashJson("boundary-test/v1", value as JsonValue))
        .toBe(await hashJson("boundary-test/v1", owned));
    }
  });

  it("keeps every owned node and every copy deeply frozen, branded, and reflection-clean", () => {
    for (const value of randomTrees(100)) {
      const owned = normalizeJson(value);
      expectDeeplyOwned(owned);
      expectDeeplyOwned(cloneJson(owned));
      expectDeeplyOwned(normalizeJson({ nested: [owned] }));
    }
  });

  it("does not trust structural lookalikes, proxies, or structured clones", () => {
    const owned = normalizeJson({ items: [{ label: "x" }] }) as JsonObject;
    expect(isOwnedJson(structuredClone(owned) as object)).toBe(false);
    expect(isOwnedJson(new Proxy(owned, {}))).toBe(false);
    expect(isOwnedJson(Object.freeze({ items: Object.freeze([Object.freeze({ label: "x" })]) }))).toBe(false);
    const forged = Object.freeze({
      items: Object.freeze([Object.defineProperty({}, "label", { get: () => "x", enumerable: true })]),
    });
    const accessor = expect.objectContaining({ code: "JSON_ACCESSOR_PROPERTY", path: "$.items[0].label" });
    expect(() => cloneJson(forged as unknown as JsonValue)).toThrowError(accessor);
    expect(() => canonicalJson(forged as unknown as JsonValue)).toThrowError(accessor);
  });

  it("ignores inherited toJSON when canonicalizing owned values", () => {
    const owned = normalizeJson({ b: [1, { c: "d" }], a: "x" });
    const expected = canonicalJson(owned);
    for (const prototype of [Object.prototype, Array.prototype] as Record<string, unknown>[]) {
      Object.defineProperty(prototype, "toJSON", { value: () => "polluted", configurable: true, writable: true });
      try {
        expect(canonicalJson(owned)).toBe(expected);
        expect(canonicalJson(cloneJson(owned))).toBe(expected);
      } finally {
        delete prototype.toJSON;
      }
    }
  });
});

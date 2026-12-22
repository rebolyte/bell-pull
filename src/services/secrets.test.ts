import { describe, expect, it } from "bun:test";
import * as z from "zod";
import { secret } from "./config-schema.ts";
import {
  collectSecretKeys,
  decryptString,
  encryptString,
  importKey,
  isEncrypted,
  makeSecretsCodec,
} from "./secrets.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");

describe("secrets", () => {
  it("roundtrips with random iv", async () => {
    const key = (await importKey(KEY))._unsafeUnwrap();
    const a = (await encryptString(key, "hunter2"))._unsafeUnwrap();
    const b = (await encryptString(key, "hunter2"))._unsafeUnwrap();
    expect(a).toStartWith("enc:v1:");
    expect(a).not.toContain("hunter2");
    expect(a).not.toBe(b);
    expect((await decryptString(key, a))._unsafeUnwrap()).toBe("hunter2");
  });

  it("passes legacy plaintext through", async () => {
    const key = (await importKey(KEY))._unsafeUnwrap();
    expect((await decryptString(key, "plain"))._unsafeUnwrap()).toBe("plain");
  });

  it("errs on tampered ciphertext, wrong key, malformed value", async () => {
    const key = (await importKey(KEY))._unsafeUnwrap();
    const other = (await importKey(OTHER_KEY))._unsafeUnwrap();
    const enc = (await encryptString(key, "hunter2"))._unsafeUnwrap();
    const [prefix, iv, ct] = [enc.slice(0, 7), ...enc.slice(7).split(":")];
    const flipped = Buffer.from(ct!, "base64");
    flipped[0] = flipped[0]! ^ 1;
    expect((await decryptString(key, `${prefix}${iv}:${flipped.toString("base64")}`)).isErr()).toBe(
      true,
    );
    expect((await decryptString(other, enc)).isErr()).toBe(true);
    expect((await decryptString(key, "enc:v1:garbage")).isErr()).toBe(true);
  });

  it("rejects keys that are not 32 bytes", async () => {
    expect((await importKey("c2hvcnQ=")).isErr()).toBe(true);
  });

  it("does not leak plaintext in errors", async () => {
    const key = (await importKey(KEY))._unsafeUnwrap();
    const result = await decryptString(key, "enc:v1:AAAA:BBBB");
    expect(JSON.stringify(result._unsafeUnwrapErr().toJSON())).not.toContain("hunter2");
  });

  describe("codec", () => {
    const keys = collectSecretKeys([z.object({ apiKey: secret(z.string()), city: z.string() })]);
    const codec = makeSecretsCodec(KEY, keys);

    it("collects secret() fields plus always-secret keys", () => {
      expect([...keys].toSorted()).toEqual([
        "accessToken",
        "apiKey",
        "clientSecret",
        "refreshToken",
      ]);
    });

    it("encrypts only secret string fields and decrypts back", async () => {
      const config = { apiKey: "k", city: "sf", refreshToken: null, accessToken: "a", n: 1 };
      const enc = (await codec.encryptConfig(config))._unsafeUnwrap();
      expect(isEncrypted(enc.apiKey)).toBe(true);
      expect(isEncrypted(enc.accessToken)).toBe(true);
      expect(enc.city).toBe("sf");
      expect(enc.refreshToken).toBeNull();
      expect(enc.n).toBe(1);
      expect((await codec.decryptConfig(enc))._unsafeUnwrap()).toEqual(config);
    });

    it("does not double-encrypt and accepts legacy plaintext", async () => {
      const once = (await codec.encryptConfig({ apiKey: "k" }))._unsafeUnwrap();
      expect((await codec.encryptConfig(once))._unsafeUnwrap()).toEqual(once);
      expect((await codec.decryptConfig({ apiKey: "legacy" }))._unsafeUnwrap()).toEqual({
        apiKey: "legacy",
      });
    });

    it("errs when a stored value is tampered", async () => {
      const result = await codec.decryptConfig({ apiKey: "enc:v1:AAAAAAAAAAAAAAAA:AAAA" });
      expect(result.isErr()).toBe(true);
    });
  });
});

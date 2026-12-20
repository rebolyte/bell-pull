import type * as z from "zod";
import { err, errAsync, ok, okAsync, Result, ResultAsync } from "neverthrow";
import { type AppError, appError } from "../errors.ts";
import { extractFieldsFromSchema } from "./config-schema.ts";

const PREFIX = "enc:v1:";
const IV_BYTES = 12;
const KEY_BYTES = 32;

export const ALWAYS_SECRET_KEYS = ["accessToken", "refreshToken", "clientSecret"] as const;

type Settings = Record<string, unknown>;

export type SecretsCodec = {
  encryptConfig: (config: Settings) => ResultAsync<Settings, AppError>;
  decryptConfig: (config: Settings) => ResultAsync<Settings, AppError>;
};

const fail = (message: string, cause?: unknown) => appError("unexpected", message, cause);

const toB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const fromB64 = (value: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(value, "base64"));

export const isEncrypted = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith(PREFIX);

export const parseKeyBytes = (keyB64: string): Result<Uint8Array<ArrayBuffer>, AppError> => {
  const bytes = fromB64(keyB64);
  return bytes.length === KEY_BYTES
    ? ok(bytes)
    : err(fail("SECRETS_KEY must be base64 of 32 bytes (openssl rand -base64 32)"));
};

export const importKey = (keyB64: string): ResultAsync<CryptoKey, AppError> =>
  parseKeyBytes(keyB64).asyncAndThen((bytes) =>
    ResultAsync.fromPromise(
      crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]),
      (cause) => fail("Failed to import SECRETS_KEY", cause),
    ),
  );

export const encryptString = (key: CryptoKey, plain: string): ResultAsync<string, AppError> => {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  return ResultAsync.fromPromise(
    crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain)),
    (cause) => fail("Failed to encrypt secret", cause),
  ).map((ct) => `${PREFIX}${toB64(iv)}:${toB64(new Uint8Array(ct))}`);
};

export const decryptString = (key: CryptoKey, value: string): ResultAsync<string, AppError> => {
  if (!isEncrypted(value)) return okAsync(value);
  const [ivB64, ctB64] = value.slice(PREFIX.length).split(":");
  if (!ivB64 || !ctB64) return errAsync(fail("Malformed secret"));
  return ResultAsync.fromPromise(
    crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(ivB64) }, key, fromB64(ctB64)),
    (cause) => fail("Failed to decrypt secret (wrong SECRETS_KEY or tampered value)", cause),
  ).map((plain) => new TextDecoder().decode(plain));
};

export const collectSecretKeys = (
  schemas: readonly (z.ZodTypeAny | undefined)[],
): ReadonlySet<string> =>
  new Set([
    ...ALWAYS_SECRET_KEYS,
    ...schemas.flatMap((schema) =>
      schema
        ? extractFieldsFromSchema(schema)
            .filter((field) => field.type === "secret")
            .map((field) => field.key)
        : [],
    ),
  ]);

const mapSecrets = (
  config: Settings,
  secretKeys: ReadonlySet<string>,
  shouldMap: (value: string) => boolean,
  convert: (value: string) => ResultAsync<string, AppError>,
): ResultAsync<Settings, AppError> =>
  ResultAsync.combine(
    Object.entries(config).map(([k, v]) =>
      secretKeys.has(k) && typeof v === "string" && shouldMap(v)
        ? convert(v).map((converted): [string, unknown] => [k, converted])
        : okAsync<[string, unknown], AppError>([k, v]),
    ),
  ).map((entries) => Object.fromEntries(entries));

export const makeSecretsCodec = (keyB64: string, secretKeys: ReadonlySet<string>): SecretsCodec => {
  const key = importKey(keyB64);
  return {
    encryptConfig: (config) =>
      key.andThen((k) =>
        mapSecrets(
          config,
          secretKeys,
          (v) => !isEncrypted(v),
          (v) => encryptString(k, v),
        ),
      ),
    decryptConfig: (config) =>
      key.andThen((k) => mapSecrets(config, secretKeys, isEncrypted, (v) => decryptString(k, v))),
  };
};

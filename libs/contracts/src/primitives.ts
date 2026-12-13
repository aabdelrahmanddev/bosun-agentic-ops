import { z } from 'zod';

/** Any JSON value. Used wherever a payload is carried without the platform interpreting it. */
export const JsonValueSchema = z.json();
export type JsonValue = z.infer<typeof JsonValueSchema>;

/** A JSON object: tool inputs, step inputs, model output. */
export const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
export type JsonObject = z.infer<typeof JsonObjectSchema>;

/**
 * A JSON Schema document (draft 2020-12). Typed loosely on purpose: the platform passes these to the gateway,
 * to the model as an output schema and to a JSON Schema validator; it does not model the vocabulary itself.
 */
export const JsonSchemaSchema = JsonObjectSchema;
export type JsonSchema = z.infer<typeof JsonSchemaSchema>;

/** Lower-case hex SHA-256. Every content hash in the platform has this form. */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 lower-case hex characters');
export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

/** ISO-8601 instant in UTC (`2026-12-13T10:15:00.000Z`). Offsets are rejected so that strings sort by time. */
export const IsoDateTimeSchema = z.iso.datetime();
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>;

/** ISO-8601 duration (`PT72H`, `PT60S`). Used for deadlines, time-outs and approval expiry in the spec. */
export const IsoDurationSchema = z.iso.duration();
export type IsoDuration = z.infer<typeof IsoDurationSchema>;

/** Seconds since the Unix epoch. Used in signed tokens and for DynamoDB time-to-live attributes. */
export const EpochSecondsSchema = z.int().nonnegative();
export type EpochSeconds = z.infer<typeof EpochSecondsSchema>;

/** Characters allowed in a base64url segment without padding. */
export const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, 'expected base64url without padding');

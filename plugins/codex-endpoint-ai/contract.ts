import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MAX_CUSTOM_INSTRUCTIONS_CHARS, REASONING_EFFORTS } from "./lib/responses.ts";
import { MAX_AUDIO_BYTES } from "./lib/transcription.ts";

const failure = z.object({ ok: z.literal(false), message: z.string() }).strict();

export const hostContract = defineRpcContract({
  status: {
    input: z.object({ timeoutMs: z.number().int().min(100).max(10_000) }).strict(),
    output: z.discriminatedUnion("ready", [
      z.object({ ready: z.literal(true) }).strict(),
      z.object({ ready: z.literal(false), message: z.string() }).strict(),
    ]),
    experimental_retryable: true,
  },
  complete: {
    input: z
      .object({
        prompt: z.string().min(1).max(4 * 1024 * 1024),
        model: z.string().trim().min(1).max(200),
        reasoningEffort: z.enum(REASONING_EFFORTS),
        customInstructions: z.string().max(MAX_CUSTOM_INSTRUCTIONS_CHARS),
        timeoutMs: z.number().int().min(100).max(30_000),
      })
      .strict(),
    // Failures come back as data so the safe message reaches the server as is.
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), text: z.string() }).strict(),
      failure,
    ]),
  },
  transcribe: {
    input: z
      .object({
        audioBase64: z.string().min(1).max(Math.ceil(MAX_AUDIO_BYTES / 3) * 4),
        mimeType: z.string().max(200),
        model: z.string().trim().min(1).max(200),
        hint: z.string().nullable(),
        timeoutMs: z.number().int().min(100).max(70_000),
      })
      .strict(),
    // Empty text means that the audio has no speech.
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), text: z.string() }).strict(),
      failure,
    ]),
  },
});

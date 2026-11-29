/**
 * Phone dictation before a session exists: transcribe a clip with Gemini on
 * Databricks via the machine RPC `<machineId>:transcribe`.
 *
 * Contract: docs/plans/pi-happy-dictation.md (same payload, env and behaviour
 * as packages/pi-happy/extensions/transcribe.ts). HTTP goes through axios so
 * https_proxy is honoured.
 *
 * Env, read at call time: DATABRICKS_TOKEN (required), DATABRICKS_GEMINI_BASE,
 * DATABRICKS_STT_MODEL, DATABRICKS_STT_FALLBACK_MODEL ("" = none),
 * DATABRICKS_STT_THINKING ("" = none).
 *
 * Errors returned (and logged) are short strings: never the token, headers or
 * audio, and never an error object (an AxiosError carries the Authorization header).
 */
import axios from 'axios';

import { logger } from '@/ui/logger';

export const ALLOWED_MIME_TYPES = ['audio/mp4', 'audio/m4a', 'audio/aac', 'audio/ogg', 'audio/wav'] as const;
export const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
/**
 * Whole-call budget: happy-server drops an RPC after 30 s (RPC_CALL_TIMEOUT_MS), so both
 * attempts must end before then. The fallback runs only with MIN_FALLBACK_MS left.
 */
export const BUDGET_MS = 27_000;
export const MIN_FALLBACK_MS = 8_000;

const DEFAULT_BASE = 'https://dbc-b40437c6-87d6.cloud.databricks.com/ai-gateway/gemini';
const DEFAULT_MODEL = 'model_service.models.1adp-gemini-4-carbon';
const DEFAULT_FALLBACK = 'model_service.models.1adp-gemini-4-hydrogen';
const ERROR_BODY_LIMIT = 200;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

const PROMPT =
  'Transcribe the speech verbatim. Return only the transcript, no commentary; ' +
  'return nothing if there is no speech. The speaker may mix Chinese and English; ' +
  'keep each word in the language spoken. Write code identifiers, file names and ' +
  'technical terms as they would be typed (e.g. main.c, UART).';

export type TranscribeResult =
  | { success: true; text: string; model: string; note?: string }
  | { success: false; error: string };

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function redact(text: string, token?: string): string {
  const withoutBearer = text.replace(BEARER_PATTERN, 'Bearer [redacted]');
  return token ? withoutBearer.split(token).join('[redacted]') : withoutBearer;
}

function describeError(error: unknown, token?: string): string {
  if (error === undefined || error === null) {
    return String(error);
  }
  if (typeof error === 'string') {
    return redact(error, token);
  }
  if (typeof error === 'object') {
    const shaped = error as { message?: unknown; code?: unknown; response?: { status?: unknown } };
    const message = typeof shaped.message === 'string'
      ? shaped.message
      : typeof shaped.code === 'string' ? shaped.code : Object.prototype.toString.call(error);
    const status = shaped.response?.status;
    return redact(typeof status === 'number' ? `${message} (status ${status})` : message, token);
  }
  return redact(String(error), token);
}

function validate(request: unknown): { audio: string; mimeType: string } | string {
  if (typeof request !== 'object' || request === null) {
    return 'Invalid request';
  }
  const { audio, mimeType } = request as { audio?: unknown; mimeType?: unknown };
  if (typeof audio !== 'string' || audio.length === 0) {
    return 'No audio in the request';
  }
  if (typeof mimeType !== 'string' || !(ALLOWED_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return 'Unsupported audio type';
  }
  if (audio.length % 4 !== 0 || !BASE64_PATTERN.test(audio)) {
    return 'Audio is not valid base64';
  }
  const padding = audio.endsWith('==') ? 2 : audio.endsWith('=') ? 1 : 0;
  const decodedBytes = (audio.length / 4) * 3 - padding;
  if (decodedBytes > MAX_AUDIO_BYTES) {
    return 'Audio is larger than 3 MB';
  }
  return { audio, mimeType };
}

const shortModel = (model: string) => model.replace(/^.*\.(1adp-)?/, '');

const clip = (text: string) => text.slice(0, ERROR_BODY_LIMIT);

async function geminiTranscribe(
  model: string,
  audio: string,
  mimeType: string,
  token: string,
  timeoutMs: number,
): Promise<string> {
  const base = (process.env.DATABRICKS_GEMINI_BASE ?? DEFAULT_BASE).replace(/\/+$/, '');
  const thinking = process.env.DATABRICKS_STT_THINKING ?? 'low';

  let response: { status: number; data: unknown };
  try {
    response = await axios.post(
      `${base}/v1beta/models/${model}:generateContent`,
      {
        ...(thinking ? { generationConfig: { thinkingConfig: { thinkingLevel: thinking } } } : {}),
        contents: [
          {
            role: 'user',
            parts: [{ text: PROMPT }, { inlineData: { mimeType, data: audio } }],
          },
        ],
      },
      {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        timeout: timeoutMs,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        responseType: 'text',
        transformResponse: [(body: unknown) => body],
        validateStatus: () => true,
      },
    );
  } catch (error) {
    // Message only: the error object holds the request config and its Authorization header.
    throw new Error(clip(describeError(error, token)));
  }

  const body = typeof response.data === 'string' ? response.data : JSON.stringify(response.data ?? '');
  if (response.status < 200 || response.status >= 300) {
    throw new Error(clip(redact(`HTTP ${response.status}: ${body.slice(0, ERROR_BODY_LIMIT)}`, token)));
  }

  let data: {
    promptFeedback?: { blockReason?: string };
    candidates?: { content?: { parts?: { text?: unknown; thought?: boolean }[] } }[];
  };
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error('Unreadable response from Gemini');
  }
  const block = data?.promptFeedback?.blockReason;
  if (block) {
    throw new Error(`blocked (${String(block).slice(0, 40)})`);
  }
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((part) => typeof part?.text === 'string' && !part.thought)
    .map((part) => part.text as string)
    .join('')
    .trim();
}

/** Main model, then the fallback once on an error. An empty transcript is not an error. */
export async function transcribe(request: unknown): Promise<TranscribeResult> {
  try {
    const valid = validate(request);
    if (typeof valid === 'string') {
      return { success: false, error: valid };
    }
    const token = process.env.DATABRICKS_TOKEN;
    if (!token) {
      return { success: false, error: 'DATABRICKS_TOKEN is not set on the computer' };
    }

    const model = process.env.DATABRICKS_STT_MODEL ?? DEFAULT_MODEL;
    const fallback = process.env.DATABRICKS_STT_FALLBACK_MODEL ?? DEFAULT_FALLBACK;
    const deadline = Date.now() + BUDGET_MS;
    try {
      const text = await geminiTranscribe(model, valid.audio, valid.mimeType, token, BUDGET_MS);
      return { success: true, text, model };
    } catch (first) {
      const firstMessage = (first as Error).message;
      logger.debug(`[transcribe] ${shortModel(model)} failed: ${firstMessage}`);
      const left = deadline - Date.now();
      if (!fallback || fallback === model || left < MIN_FALLBACK_MS) {
        return { success: false, error: `${shortModel(model)} failed: ${firstMessage}` };
      }
      const note = `${shortModel(model)} failed: ${firstMessage}`;
      try {
        const text = await geminiTranscribe(fallback, valid.audio, valid.mimeType, token, left);
        return { success: true, text, model: fallback, note };
      } catch (second) {
        const secondMessage = (second as Error).message;
        logger.debug(`[transcribe] ${shortModel(fallback)} failed: ${secondMessage}`);
        return { success: false, error: `${note}; ${shortModel(fallback)} failed: ${secondMessage}` };
      }
    }
  } catch (error) {
    logger.debug('[transcribe] unexpected failure', describeError(error));
    return { success: false, error: 'Transcription failed' };
  }
}

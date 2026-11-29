import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join, posix } from 'node:path';
import * as z from 'zod';

import { describeError, logger } from '../vendor/logger';
import type { PiHappyImageContent, PiHappyModelLike, PiHappyUserContent } from './types';

/** Server limit on an encrypted attachment blob (`attachmentRoutes.ts` `MAX_FILE_SIZE`). */
export const MAX_ENCRYPTED_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Where non-image attachments (and images a text-only model cannot read inline) land inside the session's `cwd`. */
export const WORKSPACE_ATTACHMENTS_DIR = '.happy/attachments';

/**
 * Session-protocol `file` event sent by the phone ahead of a user message:
 * either wrapped (`{ role: 'session', content: { type: 'session', data: envelope } }`,
 * what Android/iOS/web write today) or direct (`{ role: 'session', content: envelope }`).
 * `image.thumbhash` is optional because native mobile pickers do not compute one.
 */
const fileEventDataSchema = z.object({
  id: z.string(),
  time: z.number(),
  role: z.literal('user'),
  ev: z.object({
    t: z.literal('file'),
    ref: z.string().min(1),
    name: z.string(),
    size: z.number(),
    mimeType: z.string().optional(),
    image: z
      .object({
        width: z.number(),
        height: z.number(),
        thumbhash: z.string().optional(),
      })
      .optional(),
  }),
});

export type InboundFileEvent = z.infer<typeof fileEventDataSchema>['ev'];

const wrappedFileMessageSchema = z.object({
  role: z.literal('session'),
  content: z.object({
    type: z.literal('session'),
    data: fileEventDataSchema,
  }),
});

const directFileMessageSchema = z.object({
  role: z.literal('session'),
  content: fileEventDataSchema,
});

export function parseInboundFileEvent(message: unknown): InboundFileEvent | null {
  const wrapped = wrappedFileMessageSchema.safeParse(message);
  if (wrapped.success) {
    return wrapped.data.content.data.ev;
  }
  const direct = directFileMessageSchema.safeParse(message);
  return direct.success ? direct.data.content.ev : null;
}

export type DownloadedAttachment = {
  name: string;
  data: Uint8Array;
  mimeType?: string;
};

export type InboundAttachmentOutcome =
  | ({ ok: true } & DownloadedAttachment)
  | { ok: false; name: string };

export type SupportedInlineImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/**
 * Detect the four raster formats pi and LLM vision APIs accept from the bytes'
 * magic header, ignoring the wire `mimeType` (mobile pickers may omit it or
 * report `application/octet-stream` or `image/heic` for re-encoded bytes).
 */
export function detectInlineImageMime(data: Uint8Array): SupportedInlineImageMime | null {
  if (
    data.length >= 8
    && data[0] === 0x89
    && data[1] === 0x50
    && data[2] === 0x4e
    && data[3] === 0x47
    && data[4] === 0x0d
    && data[5] === 0x0a
    && data[6] === 0x1a
    && data[7] === 0x0a
  ) {
    return 'image/png';
  }

  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }

  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38 && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) {
    return 'image/gif';
  }

  if (
    data.length >= 12
    && data[0] === 0x52
    && data[1] === 0x49
    && data[2] === 0x46
    && data[3] === 0x46
    && data[8] === 0x57
    && data[9] === 0x45
    && data[10] === 0x42
    && data[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Whether `model` accepts `ImageContent` blocks. Models whose `input` list is
 * absent (minimal test doubles, older pi) default to accepting images, matching
 * pi's own prompt path; an explicit `input` without `'image'` routes images to
 * workspace files instead so a text-only model still gets a path it can inspect.
 */
export function modelSupportsImages(model: PiHappyModelLike | undefined): boolean {
  if (!model || !Array.isArray(model.input)) {
    return true;
  }
  return model.input.includes('image');
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_FILENAME_BYTES = 120;

/**
 * Strip path components, control characters and Windows/shell-hostile characters
 * from a phone-supplied filename, cap at 120 UTF-8 bytes, and fall back to
 * `attachment` when nothing safe remains. The result is always a single leaf name.
 */
export function sanitizeAttachmentFilename(name: string): string {
  const leaf = name.replaceAll('\\', '/').split('/').filter(part => part.length > 0).at(-1) ?? '';
  let clean = '';
  for (const ch of leaf) {
    const code = ch.codePointAt(0)!;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    clean += '<>:"|?*'.includes(ch) ? '_' : ch;
  }
  clean = clean.replace(/^[.\s]+|[.\s]+$/g, '');

  let bounded = '';
  let bytes = 0;
  for (const ch of clean) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > MAX_FILENAME_BYTES) {
      break;
    }
    bounded += ch;
    bytes += size;
  }
  bounded = bounded.replace(/^[.\s]+|[.\s]+$/g, '');

  if (!bounded || bounded === '.' || bounded === '..') {
    return 'attachment';
  }
  if (WINDOWS_RESERVED.test(bounded)) {
    return `_${bounded}`;
  }
  return bounded;
}

function splitStemAndExt(safeName: string): { stem: string; ext: string } {
  const dot = safeName.lastIndexOf('.');
  if (dot <= 0 || dot === safeName.length - 1) {
    return { stem: safeName, ext: '' };
  }
  return { stem: safeName.slice(0, dot), ext: safeName.slice(dot) };
}

/**
 * Atomically write `data` into `<cwd>/.happy/attachments/` without clobbering an
 * existing file (`wx`), returning the POSIX relative path (`'.happy/attachments/...'`)
 * for inclusion in the user prompt.
 */
export async function writeAttachmentToWorkspace(
  cwd: string,
  name: string,
  data: Uint8Array,
): Promise<string> {
  const dir = join(cwd, '.happy', 'attachments');
  await mkdir(dir, { recursive: true });

  const safe = sanitizeAttachmentFilename(name);
  const { stem, ext } = splitStemAndExt(safe);

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0
      ? safe
      : attempt < 99
        ? `${stem}-${attempt}${ext}`
        : `${stem}-${randomUUID().slice(0, 8)}${ext}`;
    const fullPath = join(dir, candidate);
    try {
      const handle = await open(fullPath, 'wx', 0o600);
      try {
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
      return posix.join(WORKSPACE_ATTACHMENTS_DIR, candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        continue;
      }
      throw error;
    }
  }

  throw new Error('Could not allocate attachment filename');
}

export type PreparedInboundPrompt = {
  /** `null` when nothing remains to send to pi (blank text and no surviving attachments). */
  content: PiHappyUserContent | null;
  failedNames: string[];
};

/**
 * Combine a phone message's text with its claimed attachment outcomes for the
 * target `model` and `cwd`.
 */
export async function prepareInboundContent(
  rawText: string,
  outcomes: readonly InboundAttachmentOutcome[],
  options: {
    cwd: string;
    model?: PiHappyModelLike;
    writeFile?: (cwd: string, name: string, data: Uint8Array) => Promise<string>;
  },
): Promise<PreparedInboundPrompt> {
  const failedNames: string[] = [];
  const images: PiHappyImageContent[] = [];
  const savedPaths: string[] = [];
  const allowInlineImages = modelSupportsImages(options.model);
  const save = options.writeFile ?? writeAttachmentToWorkspace;

  for (const outcome of outcomes) {
    if (!outcome.ok) {
      failedNames.push(outcome.name);
      continue;
    }

    const imageMime = allowInlineImages ? detectInlineImageMime(outcome.data) : null;
    if (imageMime) {
      images.push({
        type: 'image',
        data: Buffer.from(outcome.data).toString('base64'),
        mimeType: imageMime,
      });
      continue;
    }

    try {
      const relPath = await save(options.cwd, outcome.name, outcome.data);
      savedPaths.push(relPath);
    } catch (error) {
      logger.debug('failed to save inbound attachment to workspace', describeError(error));
      failedNames.push(outcome.name);
    }
  }

  const trimmed = rawText.trim();
  if (trimmed.length === 0 && images.length === 0 && savedPaths.length === 0) {
    return { content: null, failedNames };
  }

  const fileLines = savedPaths.map(p => `[Attached file saved to ${p}]`);
  let text = trimmed;
  if (fileLines.length > 0) {
    text = text.length > 0 ? `${text}\n\n${fileLines.join('\n')}` : fileLines.join('\n');
  }

  if (images.length === 0) {
    return { content: text, failedNames };
  }

  return {
    content: [{ type: 'text', text }, ...images],
    failedNames,
  };
}

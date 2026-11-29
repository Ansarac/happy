import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  detectInlineImageMime,
  modelSupportsImages,
  parseInboundFileEvent,
  prepareInboundContent,
  sanitizeAttachmentFilename,
  writeAttachmentToWorkspace,
} from '../attachments';

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF87_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01]);
const GIF89_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01]);
const WEBP_HEADER = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const PDF_HEADER = new TextEncoder().encode('%PDF-1.7\n');

describe('parseInboundFileEvent', () => {
  it('parses both wrapped mobile file records and direct session envelopes, with or without image/thumbhash', () => {
    expect(
      parseInboundFileEvent({
        role: 'session',
        content: {
          type: 'session',
          data: {
            id: 'e1',
            time: 100,
            role: 'user',
            ev: { t: 'file', ref: 'sessions/s1/a.enc', name: 'photo.jpg', size: 123, image: { width: 640, height: 480 } },
          },
        },
      }),
    ).toEqual({
      t: 'file',
      ref: 'sessions/s1/a.enc',
      name: 'photo.jpg',
      size: 123,
      image: { width: 640, height: 480 },
    });

    expect(
      parseInboundFileEvent({
        role: 'session',
        content: {
          id: 'e2',
          time: 200,
          role: 'user',
          ev: { t: 'file', ref: 'r2', name: 'spec.pdf', size: 99, mimeType: 'application/pdf' },
        },
      }),
    ).toEqual({
      t: 'file',
      ref: 'r2',
      name: 'spec.pdf',
      size: 99,
      mimeType: 'application/pdf',
    });
  });

  it('rejects agent envelopes, non-file events, and empty refs', () => {
    expect(parseInboundFileEvent({ role: 'user', content: { type: 'text', text: 'hi' } })).toBeNull();
    expect(
      parseInboundFileEvent({
        role: 'session',
        content: { id: 'e', time: 1, role: 'agent', ev: { t: 'file', ref: 'r', name: 'a', size: 1 } },
      }),
    ).toBeNull();
    expect(
      parseInboundFileEvent({
        role: 'session',
        content: { id: 'e', time: 1, role: 'user', ev: { t: 'text', text: 'hi' } },
      }),
    ).toBeNull();
    expect(
      parseInboundFileEvent({
        role: 'session',
        content: { id: 'e', time: 1, role: 'user', ev: { t: 'file', ref: '', name: 'a', size: 1 } },
      }),
    ).toBeNull();
  });
});

describe('detectInlineImageMime', () => {
  it('recognizes PNG, JPEG, GIF and WebP from magic bytes and rejects other payloads', () => {
    expect(detectInlineImageMime(PNG_HEADER)).toBe('image/png');
    expect(detectInlineImageMime(JPEG_HEADER)).toBe('image/jpeg');
    expect(detectInlineImageMime(GIF87_HEADER)).toBe('image/gif');
    expect(detectInlineImageMime(GIF89_HEADER)).toBe('image/gif');
    expect(detectInlineImageMime(WEBP_HEADER)).toBe('image/webp');
    expect(detectInlineImageMime(PDF_HEADER)).toBeNull();
    expect(detectInlineImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull();
  });
});

describe('modelSupportsImages', () => {
  it('defaults to true when input modalities are absent and checks for image otherwise', () => {
    expect(modelSupportsImages(undefined)).toBe(true);
    expect(modelSupportsImages({ name: 'test' })).toBe(true);
    expect(modelSupportsImages({ name: 'vision', input: ['text', 'image'] })).toBe(true);
    expect(modelSupportsImages({ name: 'text-only', input: ['text'] })).toBe(false);
  });
});

describe('sanitizeAttachmentFilename', () => {
  it('strips paths, control characters, hostile characters, reserved names and oversized names', () => {
    expect(sanitizeAttachmentFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeAttachmentFilename('C:\\Users\\me\\notes?.txt')).toBe('notes_.txt');
    expect(sanitizeAttachmentFilename('  ..hidden.. ')).toBe('hidden');
    expect(sanitizeAttachmentFilename('...')).toBe('attachment');
    expect(sanitizeAttachmentFilename('')).toBe('attachment');
    expect(sanitizeAttachmentFilename('a\u001b[2Jb\nc.pdf')).toBe('a[2Jbc.pdf');
    expect(sanitizeAttachmentFilename('CON.txt')).toBe('_CON.txt');
    expect(sanitizeAttachmentFilename(`${'é'.repeat(100)}.txt`).length).toBeLessThanOrEqual(65);
  });
});

describe('writeAttachmentToWorkspace', () => {
  it('writes under .happy/attachments/ and disambiguates collisions without overwriting', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'pi-happy-att-'));
    try {
      const first = await writeAttachmentToWorkspace(cwd, '../report.pdf', PDF_HEADER);
      const second = await writeAttachmentToWorkspace(cwd, 'report.pdf', new Uint8Array([1, 2, 3]));
      const third = await writeAttachmentToWorkspace(cwd, 'README', new Uint8Array([4]));

      expect(first).toBe('.happy/attachments/report.pdf');
      expect(second).toBe('.happy/attachments/report-1.pdf');
      expect(third).toBe('.happy/attachments/README');

      expect(new Uint8Array(await readFile(join(cwd, first)))).toEqual(PDF_HEADER);
      expect(new Uint8Array(await readFile(join(cwd, second)))).toEqual(new Uint8Array([1, 2, 3]));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe('prepareInboundContent', () => {
  it('sends raster images inline on vision models, even with no caption', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'pi-happy-prep-'));
    try {
      const imageOnly = await prepareInboundContent('   ', [{ ok: true, name: 'shot.png', data: PNG_HEADER }], {
        cwd,
        model: { name: 'opus', input: ['text', 'image'] },
      });
      expect(imageOnly.failedNames).toEqual([]);
      expect(imageOnly.content).toEqual([
        { type: 'text', text: '' },
        { type: 'image', data: Buffer.from(PNG_HEADER).toString('base64'), mimeType: 'image/png' },
      ]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('saves non-image files (and images when the model is text-only) to the workspace and appends references', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'pi-happy-prep-'));
    try {
      const mixed = await prepareInboundContent(
        'Check both',
        [
          { ok: true, name: 'diagram.jpg', data: JPEG_HEADER },
          { ok: true, name: 'spec.pdf', data: PDF_HEADER },
        ],
        { cwd, model: { name: 'vision', input: ['text', 'image'] } },
      );
      expect(mixed.content).toEqual([
        { type: 'text', text: 'Check both\n\n[Attached file saved to .happy/attachments/spec.pdf]' },
        { type: 'image', data: Buffer.from(JPEG_HEADER).toString('base64'), mimeType: 'image/jpeg' },
      ]);

      const textOnly = await prepareInboundContent(
        '',
        [{ ok: true, name: 'diagram.jpg', data: JPEG_HEADER }],
        { cwd, model: { name: 'blind', input: ['text'] } },
      );
      expect(textOnly.content).toBe('[Attached file saved to .happy/attachments/diagram.jpg]');
      await writeFile(join(cwd, 'touch'), 'ok');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('records failed downloads and returns null content when nothing survives', async () => {
    const result = await prepareInboundContent(
      '  ',
      [{ ok: false, name: 'broken.png' }],
      { cwd: tmpdir() },
    );
    expect(result).toEqual({ content: null, failedNames: ['broken.png'] });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPost } = vi.hoisted(() => ({ mockPost: vi.fn() }));

vi.mock('axios', () => ({
  default: { post: mockPost, isAxiosError: (e: unknown) => Boolean((e as { isAxiosError?: unknown })?.isAxiosError) },
}));

import { transcribe } from '../transcribe';

const TOKEN = 'dapi-secret-token-123';
const AUDIO = Buffer.from('fake audio bytes').toString('base64');
const MAIN = 'model_service.models.1adp-gemini-4-carbon';
const FALLBACK = 'model_service.models.1adp-gemini-4-hydrogen';
const ENV_KEYS = [
  'DATABRICKS_TOKEN',
  'DATABRICKS_GEMINI_BASE',
  'DATABRICKS_STT_MODEL',
  'DATABRICKS_STT_FALLBACK_MODEL',
  'DATABRICKS_STT_THINKING',
];

const ok = (parts: unknown[]) => ({
  status: 200,
  data: JSON.stringify({ candidates: [{ content: { parts } }] }),
});

describe('transcribe', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    mockPost.mockReset();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.DATABRICKS_TOKEN = TOKEN;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('validation', () => {
    it.each([
      ['not an object', undefined],
      ['no audio', { mimeType: 'audio/mp4' }],
      ['empty audio', { audio: '', mimeType: 'audio/mp4' }],
      ['non-string audio', { audio: 42, mimeType: 'audio/mp4' }],
      ['no mimeType', { audio: AUDIO }],
      ['mimeType outside the allowlist', { audio: AUDIO, mimeType: 'audio/mpeg' }],
      ['audio that is not base64', { audio: 'not base64!!', mimeType: 'audio/mp4' }],
    ])('rejects %s without a network call', async (_name, request) => {
      const result = await transcribe(request);
      expect(result.success).toBe(false);
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('rejects audio over 3 MB decoded and accepts exactly 3 MB', async () => {
      const over = Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64');
      const result = await transcribe({ audio: over, mimeType: 'audio/mp4' });
      expect(result).toEqual({ success: false, error: 'Audio is larger than 3 MB' });
      expect(mockPost).not.toHaveBeenCalled();

      mockPost.mockResolvedValueOnce(ok([{ text: 'hi' }]));
      const exact = Buffer.alloc(3 * 1024 * 1024).toString('base64');
      expect((await transcribe({ audio: exact, mimeType: 'audio/mp4' })).success).toBe(true);
    });

    it.each(['audio/mp4', 'audio/m4a', 'audio/aac', 'audio/ogg', 'audio/wav'])('accepts %s', async (mimeType) => {
      mockPost.mockResolvedValueOnce(ok([{ text: 'hi' }]));
      expect((await transcribe({ audio: AUDIO, mimeType })).success).toBe(true);
    });
  });

  describe('success', () => {
    it('sends generateContent with inlineData, thinking level and a bearer token', async () => {
      mockPost.mockResolvedValueOnce(ok([{ text: 'hi' }]));
      await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });

      const [url, body, config] = mockPost.mock.calls[0]!;
      expect(url).toMatch(new RegExp(`/v1beta/models/${MAIN}:generateContent$`));
      expect(body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: 'low' } });
      expect(body.contents[0].parts[1]).toEqual({ inlineData: { mimeType: 'audio/mp4', data: AUDIO } });
      expect(config.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(config.timeout).toBe(27_000);
    });

    it('drops thought parts, joins the rest and trims', async () => {
      mockPost.mockResolvedValueOnce(
        ok([{ text: 'thinking...', thought: true }, { text: '  hello ' }, { text: 'world\n' }, { inlineData: {} }]),
      );
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' })).toEqual({
        success: true,
        text: 'hello world',
        model: MAIN,
      });
    });

    it('returns an empty text for no speech', async () => {
      mockPost.mockResolvedValueOnce({ status: 200, data: JSON.stringify({ candidates: [{ content: {} }] }) });
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' })).toEqual({ success: true, text: '', model: MAIN });
      expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it('reads the environment at call time', async () => {
      process.env.DATABRICKS_GEMINI_BASE = 'https://gemini.test/base/';
      process.env.DATABRICKS_STT_MODEL = 'custom-model';
      process.env.DATABRICKS_STT_THINKING = '';
      mockPost.mockResolvedValueOnce(ok([{ text: 'x' }]));
      const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });

      expect(result).toMatchObject({ success: true, model: 'custom-model' });
      const [url, body] = mockPost.mock.calls[0]!;
      expect(url).toBe('https://gemini.test/base/v1beta/models/custom-model:generateContent');
      expect(body.generationConfig).toBeUndefined();
    });
  });

  describe('errors and fallback', () => {
    it('turns a blockReason into an error (and tries the fallback)', async () => {
      const blocked = { status: 200, data: JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }) };
      mockPost.mockResolvedValueOnce(blocked).mockResolvedValueOnce(blocked);
      const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });
      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('blocked (SAFETY)');
    });

    it('uses the fallback once after an error and says why in a note', async () => {
      mockPost
        .mockResolvedValueOnce({ status: 503, data: 'overloaded' })
        .mockResolvedValueOnce(ok([{ text: 'from fallback' }]));
      const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });

      expect(result).toEqual({
        success: true,
        text: 'from fallback',
        model: FALLBACK,
        note: 'gemini-4-carbon failed: HTTP 503: overloaded',
      });
      expect(mockPost).toHaveBeenCalledTimes(2);
      expect(mockPost.mock.calls[1]![0]).toContain(FALLBACK);
    });

    it('fails with both errors when the fallback fails too, without a third attempt', async () => {
      mockPost.mockResolvedValue({ status: 500, data: 'boom' });
      const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });
      expect(result).toEqual({
        success: false,
        error: 'gemini-4-carbon failed: HTTP 500: boom; gemini-4-hydrogen failed: HTTP 500: boom',
      });
      expect(mockPost).toHaveBeenCalledTimes(2);
    });

    it('does not use a fallback when it is empty', async () => {
      process.env.DATABRICKS_STT_FALLBACK_MODEL = '';
      mockPost.mockResolvedValue({ status: 500, data: 'boom' });
      const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });
      expect(result).toEqual({ success: false, error: 'gemini-4-carbon failed: HTTP 500: boom' });
      expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it('gives the fallback only the time left of the 27 s budget, and skips it under 8 s', async () => {
      const now = vi.spyOn(Date, 'now');
      try {
        now.mockReturnValue(1_000_000);
        mockPost.mockImplementationOnce(async () => {
          now.mockReturnValue(1_000_000 + 15_000);
          return { status: 500, data: 'boom' };
        });
        mockPost.mockResolvedValueOnce(ok([{ text: 'late' }]));
        await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });
        expect(mockPost.mock.calls[1]![2].timeout).toBe(12_000);

        mockPost.mockReset();
        now.mockReturnValue(2_000_000);
        mockPost.mockImplementationOnce(async () => {
          now.mockReturnValue(2_000_000 + 20_000);
          return { status: 500, data: 'slow' };
        });
        const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });
        expect(result).toEqual({ success: false, error: 'gemini-4-carbon failed: HTTP 500: slow' });
        expect(mockPost).toHaveBeenCalledTimes(1);
      } finally {
        now.mockRestore();
      }
    });

    it('does not retry the same model as its own fallback', async () => {
      process.env.DATABRICKS_STT_FALLBACK_MODEL = MAIN;
      mockPost.mockResolvedValue({ status: 500, data: 'boom' });
      await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });
      expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it('truncates HTTP bodies to about 200 characters', async () => {
      process.env.DATABRICKS_STT_FALLBACK_MODEL = '';
      mockPost.mockResolvedValue({ status: 400, data: 'x'.repeat(5000) });
      const result = (await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' })) as { error: string };
      expect(result.error.length).toBeLessThan(260);
    });

    it('reports an unreadable response', async () => {
      process.env.DATABRICKS_STT_FALLBACK_MODEL = '';
      mockPost.mockResolvedValue({ status: 200, data: '<html>' });
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' })).toEqual({
        success: false,
        error: 'gemini-4-carbon failed: Unreadable response from Gemini',
      });
    });
  });

  describe('token', () => {
    const NO_TOKEN = "No Databricks key on the computer (DATABRICKS_TOKEN or pi's databricks provider)";

    it('reports a missing token without a network call', async () => {
      delete process.env.DATABRICKS_TOKEN;
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' })).toEqual({
        success: false,
        error: NO_TOKEN,
      });
      expect(mockPost).not.toHaveBeenCalled();
    });

    it("uses pi's databricks key when DATABRICKS_TOKEN is unset", async () => {
      delete process.env.DATABRICKS_TOKEN;
      const getToken = vi.fn(async () => 'pi-key');
      mockPost.mockResolvedValueOnce(ok([{ text: 'hi' }]));
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }, getToken)).toEqual({
        success: true,
        text: 'hi',
        model: MAIN,
      });
      expect(getToken).toHaveBeenCalledTimes(1);
      expect(mockPost.mock.calls[0]![2].headers.Authorization).toBe('Bearer pi-key');
    });

    it('prefers DATABRICKS_TOKEN and then does not ask pi', async () => {
      const getToken = vi.fn(async () => 'pi-key');
      mockPost.mockResolvedValueOnce(ok([{ text: 'hi' }]));
      await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }, getToken);
      expect(getToken).not.toHaveBeenCalled();
      expect(mockPost.mock.calls[0]![2].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    });

    it('treats an empty or failing lookup as no key, without a network call or the error text', async () => {
      delete process.env.DATABRICKS_TOKEN;
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }, async () => '')).toEqual({
        success: false,
        error: NO_TOKEN,
      });
      const failing = async () => {
        throw new Error(`lookup failed for ${TOKEN}`);
      };
      expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }, failing)).toEqual({
        success: false,
        error: NO_TOKEN,
      });
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('takes the time of the lookup out of the 27 s budget, and gives up under 8 s', async () => {
      delete process.env.DATABRICKS_TOKEN;
      const now = vi.spyOn(Date, 'now');
      try {
        now.mockReturnValue(1_000_000);
        const slow = async () => {
          now.mockReturnValue(1_000_000 + 5_000);
          return 'pi-key';
        };
        mockPost.mockResolvedValueOnce(ok([{ text: 'hi' }]));
        await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }, slow);
        expect(mockPost.mock.calls[0]![2].timeout).toBe(22_000);

        mockPost.mockReset();
        now.mockReturnValue(2_000_000);
        const tooSlow = async () => {
          now.mockReturnValue(2_000_000 + 20_000);
          return 'pi-key';
        };
        expect(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }, tooSlow)).toEqual({
          success: false,
          error: 'Finding the Databricks key took too long',
        });
        expect(mockPost).not.toHaveBeenCalled();
      } finally {
        now.mockRestore();
      }
    });

    it('never puts the token, headers or audio in an error, even from an axios error', async () => {
      const axiosError = Object.assign(new Error(`connect failed for Bearer ${TOKEN} with ${TOKEN}`), {
        isAxiosError: true,
        code: 'ECONNRESET',
        config: { headers: { Authorization: `Bearer ${TOKEN}` }, data: AUDIO },
      });
      mockPost.mockRejectedValue(axiosError);
      const result = await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' });

      expect(result.success).toBe(false);
      const text = JSON.stringify(result);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(AUDIO);
      expect(text).not.toContain('Authorization');
    });

    it('never puts the token in an HTTP error body that echoes it', async () => {
      mockPost.mockResolvedValue({ status: 401, data: 'invalid token' });
      const text = JSON.stringify(await transcribe({ audio: AUDIO, mimeType: 'audio/mp4' }));
      expect(text).not.toContain(TOKEN);
    });
  });
});

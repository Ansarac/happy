import { describe, expect, it } from 'vitest';

import {
  buildModelCatalog,
  buildModelEntry,
  buildThoughtLevels,
  clampThinkingLevel,
  contextWindowForMessage,
  findModelByCode,
  getSupportedThinkingLevels,
  MAX_PUBLISHED_MODELS,
  modelCode,
  selectablePiModels,
} from '../model-info';
import type { PiHappyModelLike } from '../types';

function model(id: string, extra: Partial<PiHappyModelLike> = {}): PiHappyModelLike {
  return { name: `Name ${id}`, id, provider: 'anthropic', contextWindow: 200_000, reasoning: true, ...extra };
}

describe('getSupportedThinkingLevels', () => {
  it('is only off for a model without reasoning', () => {
    expect(getSupportedThinkingLevels(model('a', { reasoning: false }))).toEqual(['off']);
    expect(getSupportedThinkingLevels({ name: 'bare' })).toEqual(['off']);
  });

  it('lists off..high for a reasoning model with no map; xhigh and max need a map entry', () => {
    expect(getSupportedThinkingLevels(model('a'))).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(getSupportedThinkingLevels(model('a', { thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } })))
      .toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('drops levels the map marks null', () => {
    expect(getSupportedThinkingLevels(model('a', { thinkingLevelMap: { off: null, minimal: null, xhigh: 'x' } })))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
  });
});

describe('buildThoughtLevels', () => {
  it('names the levels for display', () => {
    const levels = buildThoughtLevels(model('a', { thinkingLevelMap: { xhigh: 'x', max: 'm' } }));
    expect(levels.map(level => level.value)).toEqual(['Off', 'Minimal', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
    expect(levels[5]).toEqual({ code: 'xhigh', value: 'Extra high' });
  });
});

describe('buildModelEntry', () => {
  it('builds the contract shape', () => {
    expect(buildModelEntry(model('opus'), 'high')).toEqual({
      code: 'anthropic/opus',
      value: 'Name opus',
      providerName: 'anthropic',
      contextWindow: 200_000,
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
      defaultThinkingLevel: 'high',
    });
  });

  it('defaults to the first level when the current one is unsupported, and omits an unknown context window', () => {
    const entry = buildModelEntry(model('plain', { reasoning: false, contextWindow: undefined }), 'high')!;
    expect(entry.defaultThinkingLevel).toBe('off');
    expect('contextWindow' in entry).toBe(false);
    expect(buildModelEntry(model('zero', { contextWindow: 0 }), 'low')!.contextWindow).toBeUndefined();
    expect(buildModelEntry(model('frac', { contextWindow: 1000.7 }), 'low')!.contextWindow).toBe(1000);
  });

  it('falls back to the id for a missing name and skips models without provider or id', () => {
    expect(buildModelEntry(model('x', { name: '' }), 'off')!.value).toBe('x');
    expect(buildModelEntry({ name: 'no ids' }, 'off')).toBeUndefined();
    expect(buildModelEntry(model('x', { provider: '' }), 'off')).toBeUndefined();
  });

  it('never produces null or undefined values (the app drops all metadata on one bad entry)', () => {
    const entry = buildModelEntry(model('a', { contextWindow: undefined }), undefined)!;
    expect(Object.values(entry).every(value => value !== undefined && value !== null)).toBe(true);
    expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
  });
});

describe('selectablePiModels / buildModelCatalog', () => {
  const a = model('a');
  const b = model('b', { provider: 'openai' });
  const c = model('c');

  it('uses every available model when nothing is scoped', () => {
    expect(selectablePiModels([a, b, c], [], a).map(modelCode)).toEqual(['anthropic/a', 'openai/b', 'anthropic/c']);
    expect(selectablePiModels([a, b, c], undefined, a)).toHaveLength(3);
  });

  it('narrows to --models when set', () => {
    expect(selectablePiModels([a, b, c], [{ model: b }], b).map(modelCode)).toEqual(['openai/b']);
  });

  it('always includes the current model, even when outside the scope or the available list', () => {
    expect(selectablePiModels([a, b], [{ model: b }], c).map(modelCode)).toEqual(['anthropic/c', 'openai/b']);
    expect(selectablePiModels([], undefined, c).map(modelCode)).toEqual(['anthropic/c']);
  });

  it('drops duplicates and models without provider/id', () => {
    expect(buildModelCatalog([a, a, { name: 'x' }], undefined, undefined, 'off').map(entry => entry.code)).toEqual(['anthropic/a']);
  });

  it(`caps at ${MAX_PUBLISHED_MODELS} and keeps the current model`, () => {
    const many = Array.from({ length: 350 }, (_, index) => model(`m${index}`));
    const current = many[340];
    const selected = selectablePiModels(many, undefined, current);
    expect(selected).toHaveLength(MAX_PUBLISHED_MODELS);
    expect(selected.map(modelCode)).toContain(modelCode(current));
    expect(selectablePiModels(many, undefined, many[3]).map(modelCode)).toContain('anthropic/m3');
  });
});

describe('findModelByCode', () => {
  it('matches provider/id exactly', () => {
    const a = model('a');
    expect(findModelByCode([a], 'anthropic/a')).toBe(a);
    expect(findModelByCode([a], 'a')).toBeUndefined();
    expect(findModelByCode([a], 'openai/a')).toBeUndefined();
  });
});

describe('contextWindowForMessage', () => {
  const current = model('cur', { contextWindow: 123_000 });
  const other = model('old', { contextWindow: 64_000 });

  it('uses the current model when the message came from it, or names nothing', () => {
    expect(contextWindowForMessage({ provider: 'anthropic', model: 'cur' }, { model: current })).toBe(123_000);
    expect(contextWindowForMessage({}, { model: current })).toBe(123_000);
  });

  it('asks the registry when the model was switched since', () => {
    expect(contextWindowForMessage(
      { provider: 'anthropic', model: 'old' },
      { model: current, modelRegistry: { getAvailable: () => [current, other] } },
    )).toBe(64_000);
  });

  it('is undefined when unknown or the registry throws', () => {
    expect(contextWindowForMessage({ provider: 'x', model: 'y' }, { model: current })).toBeUndefined();
    expect(contextWindowForMessage(
      { provider: 'x', model: 'y' },
      { model: current, modelRegistry: { getAvailable: () => { throw new Error('stale'); } } },
    )).toBeUndefined();
    expect(contextWindowForMessage({}, {})).toBeUndefined();
  });
});

describe('clampThinkingLevel', () => {
  const plain = model('plain');
  const withXhigh = model('x', { thinkingLevelMap: { xhigh: 'xhigh', minimal: null } });

  it('keeps a supported level', () => {
    expect(clampThinkingLevel(plain, 'medium')).toBe('medium');
    expect(clampThinkingLevel(withXhigh, 'xhigh')).toBe('xhigh');
  });

  it('is off for a non-reasoning model', () => {
    expect(clampThinkingLevel(model('n', { reasoning: false }), 'high')).toBe('off');
  });

  it('prefers the nearest higher supported level, then the nearest lower one', () => {
    expect(clampThinkingLevel(withXhigh, 'minimal')).toBe('low');
    expect(clampThinkingLevel(plain, 'xhigh')).toBe('high');
    expect(clampThinkingLevel(plain, 'max')).toBe('high');
  });

  it('falls back to the first supported level for an unknown one', () => {
    expect(clampThinkingLevel(plain, 'turbo')).toBe('off');
  });
});

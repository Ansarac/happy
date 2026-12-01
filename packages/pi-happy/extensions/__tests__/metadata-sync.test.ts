import { describe, expect, it, vi } from 'vitest';

import {
  applyMetadataPatch,
  collectMetadataPatch,
  collectModelMetadata,
  MODEL_METADATA_BUDGET_MS,
  syncModelMetadata,
} from '../metadata-sync';
import type { HappySessionClientLike } from '../offline-stub';
import type { PiHappyModelLike } from '../types';

const opus: PiHappyModelLike = {
  name: 'Claude Opus', id: 'opus', provider: 'anthropic', contextWindow: 200_000, reasoning: true,
  thinkingLevelMap: { xhigh: 'xhigh' },
};
const mini: PiHappyModelLike = { name: 'Mini', id: 'mini', provider: 'openai', contextWindow: 128_000, reasoning: false };

function registry(...models: PiHappyModelLike[]) {
  return { getAvailable: () => models };
}

describe('collectModelMetadata', () => {
  it('publishes the model list, current model and thinking levels', () => {
    const metadata = collectModelMetadata(
      { getThinkingLevel: () => 'medium' },
      { model: opus, modelRegistry: registry(opus, mini), scopedModels: [] },
    );

    expect(metadata.currentModelCode).toBe('anthropic/opus');
    expect(metadata.models?.map(entry => entry.code)).toEqual(['anthropic/opus', 'openai/mini']);
    expect(metadata.models?.[0]).toMatchObject({ defaultThinkingLevel: 'medium', contextWindow: 200_000 });
    expect(metadata.models?.[1]).toMatchObject({ thinkingLevels: ['off'], defaultThinkingLevel: 'off' });
    expect(metadata.thoughtLevels).toEqual([
      { code: 'off', value: 'Off' },
      { code: 'minimal', value: 'Minimal' },
      { code: 'low', value: 'Low' },
      { code: 'medium', value: 'Medium' },
      { code: 'high', value: 'High' },
      { code: 'xhigh', value: 'Extra high' },
    ]);
    expect(metadata.currentThoughtLevelCode).toBe('medium');
  });

  it('never carries operatingModes or reasoning, and is JSON-clean', () => {
    const metadata = collectModelMetadata({ getThinkingLevel: () => 'off' }, { model: mini, modelRegistry: registry(mini) });
    expect(Object.keys(metadata)).not.toContain('operatingModes');
    expect(Object.keys(metadata)).not.toContain('reasoning');
    expect(JSON.parse(JSON.stringify(metadata))).toEqual(metadata);
  });

  it('follows --models', () => {
    const metadata = collectModelMetadata(
      { getThinkingLevel: () => 'off' },
      { model: mini, modelRegistry: registry(opus, mini), scopedModels: [{ model: mini }] },
    );
    expect(metadata.models?.map(entry => entry.code)).toEqual(['openai/mini']);
  });

  it('omits fields it cannot determine instead of writing null', () => {
    expect(collectModelMetadata({}, {})).toEqual({});
  });

  it('omits currentModelCode for a model without provider and id (a bare name is not in models[])', () => {
    expect(collectModelMetadata({}, { model: { name: 'gpt-5' } })).toEqual({});
    expect(collectModelMetadata({}, { model: { name: 'gpt-5', id: 'gpt-5' } })).toEqual({});
    expect(collectModelMetadata({}, { model: { name: 'gpt-5', provider: 'openai' } })).toEqual({});
    expect(collectModelMetadata({}, { model: { name: 'gpt-5', provider: 'openai', id: 'gpt-5' } }))
      .toMatchObject({ currentModelCode: 'openai/gpt-5' });
  });

  it('omits the model list when the registry throws (stale ctx), keeps the rest', () => {
    const metadata = collectModelMetadata(
      { getThinkingLevel: () => 'low' },
      { model: opus, modelRegistry: { getAvailable: () => { throw new Error('stale'); } } },
    );
    expect(metadata.models).toBeUndefined();
    expect(metadata.currentModelCode).toBe('anthropic/opus');
    expect(metadata.currentThoughtLevelCode).toBe('low');
  });

  it('does not publish a current level the model does not support', () => {
    const metadata = collectModelMetadata({ getThinkingLevel: () => 'high' }, { model: mini });
    expect(metadata.thoughtLevels).toEqual([{ code: 'off', value: 'Off' }]);
    expect(metadata.currentThoughtLevelCode).toBeUndefined();
  });
});

describe('collectMetadataPatch', () => {
  it('adds tools and commands to the model block', () => {
    const patch = collectMetadataPatch(
      { getAllTools: () => [{ name: 'read' }], getCommands: () => [{ name: 'help' }], getThinkingLevel: () => 'off' },
      { model: mini },
    );
    expect(patch).toMatchObject({ tools: ['read'], slashCommands: ['help'], currentModelCode: 'openai/mini' });
  });
});

describe('applyMetadataPatch', () => {
  it('replaces the model block as a set so stale fields do not survive', () => {
    const merged = applyMetadataPatch(
      { path: '/x', models: [{ code: 'old' }], thoughtLevels: [{ code: 'high' }], currentThoughtLevelCode: 'high', currentModelCode: 'old' },
      { tools: ['read'], slashCommands: [], currentModelCode: 'anthropic/opus' },
    );
    expect(merged).toEqual({ path: '/x', tools: ['read'], slashCommands: [], currentModelCode: 'anthropic/opus' });
  });
});

function fakeClient(initial: Record<string, unknown> = {}) {
  let metadata: Record<string, unknown> = initial;
  const updateMetadata = vi.fn(async (handler: (m: Record<string, unknown>) => Record<string, unknown>) => {
    metadata = handler(metadata);
  });
  return {
    client: { getMetadata: () => metadata, updateMetadata } as unknown as HappySessionClientLike,
    updateMetadata,
    metadata: () => metadata,
  };
}

describe('syncModelMetadata', () => {
  it('republishes with a time budget', async () => {
    const fake = fakeClient({ path: '/x', currentModelCode: 'anthropic/opus' });
    await syncModelMetadata(fake.client, { getThinkingLevel: () => 'low' }, { model: mini, modelRegistry: registry(opus, mini) });

    expect(fake.updateMetadata).toHaveBeenCalledWith(expect.any(Function), { budgetMs: MODEL_METADATA_BUDGET_MS });
    expect(fake.metadata()).toMatchObject({ path: '/x', currentModelCode: 'openai/mini' });
    expect('currentThoughtLevelCode' in fake.metadata()).toBe(false);
    expect(fake.metadata().thoughtLevels).toEqual([{ code: 'off', value: 'Off' }]);
  });

  it('skips the update when nothing changed (second event of a model switch)', async () => {
    const fake = fakeClient();
    const pi = { getThinkingLevel: () => 'low' };
    const ctx = { model: opus, modelRegistry: registry(opus, mini) };
    await syncModelMetadata(fake.client, pi, ctx);
    await syncModelMetadata(fake.client, pi, ctx);
    expect(fake.updateMetadata).toHaveBeenCalledTimes(1);

    await syncModelMetadata(fake.client, { getThinkingLevel: () => 'high' }, ctx);
    expect(fake.updateMetadata).toHaveBeenCalledTimes(2);
    expect(fake.metadata().currentThoughtLevelCode).toBe('high');
  });
});

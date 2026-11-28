import {
  buildModelCatalog,
  buildThoughtLevels,
  getSupportedThinkingLevels,
  modelCode,
  type HappyModelEntry,
  type HappyThoughtLevelEntry,
} from './model-info';
import type { HappySessionMetadata } from './happy-session-client';
import type { HappySessionClientLike } from './offline-stub';
import type {
  PiExtensionApiLike,
  PiHappyExtensionContext,
} from './types';

/** The model and thinking-level fields of the session metadata. */
export type PiHappyModelMetadata = {
  currentModelCode?: string;
  models?: HappyModelEntry[];
  thoughtLevels?: HappyThoughtLevelEntry[];
  currentThoughtLevelCode?: string;
};

export type PiHappyMetadataPatch = PiHappyModelMetadata & {
  tools: string[];
  slashCommands: string[];
};

const MODEL_METADATA_KEYS = ['currentModelCode', 'models', 'thoughtLevels', 'currentThoughtLevelCode'] as const;

/**
 * Longest a model/thinking-level republish may wait for the server. These run
 * inside pi event handlers (pi awaits them), so an unreachable server must not
 * hold pi up.
 */
export const MODEL_METADATA_BUDGET_MS = 4_000;

/**
 * Model and thinking-level metadata for the phone. A field that cannot be
 * determined is left out (never null): the app drops all metadata when one entry
 * is malformed. Reading the registry can throw when pi has just invalidated the
 * context, in which case the model list is simply omitted.
 */
export function collectModelMetadata(
  pi: Pick<PiExtensionApiLike, 'getThinkingLevel'>,
  ctx: Pick<PiHappyExtensionContext, 'model' | 'modelRegistry' | 'scopedModels'>,
): PiHappyModelMetadata {
  const model = ctx.model;
  const level = safely(() => pi.getThinkingLevel?.());
  const currentLevel = typeof level === 'string' ? level : undefined;
  const result: PiHappyModelMetadata = {};

  // Only a provider/id code: a bare model name is not in `models`, so the app's
  // picker could not match it.
  const code = modelCode(model);
  if (code) {
    result.currentModelCode = code;
  }

  const available = safely(() => ctx.modelRegistry?.getAvailable());
  if (available) {
    const scoped = safely(() => ctx.scopedModels);
    const models = buildModelCatalog(available, scoped, model, currentLevel);
    if (models.length > 0) {
      result.models = models;
    }
  }

  if (model && modelCode(model)) {
    const levels = getSupportedThinkingLevels(model);
    result.thoughtLevels = buildThoughtLevels(model);
    if (currentLevel !== undefined && levels.includes(currentLevel)) {
      result.currentThoughtLevelCode = currentLevel;
    }
  }

  return result;
}

function safely<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function collectMetadataPatch(
  pi: Pick<PiExtensionApiLike, 'getAllTools' | 'getCommands' | 'getThinkingLevel'>,
  ctx: Pick<PiHappyExtensionContext, 'model' | 'modelRegistry' | 'scopedModels'>,
): PiHappyMetadataPatch {
  return {
    tools: pi.getAllTools().map(tool => tool.name),
    slashCommands: pi.getCommands().map(command => command.name),
    ...collectModelMetadata(pi, ctx),
  };
}

/**
 * Merge a patch into existing metadata. The model fields are replaced as a set:
 * one the patch lacks is removed, so a stale thinking-level list never outlives
 * the model it described.
 */
export function applyMetadataPatch(
  metadata: HappySessionMetadata,
  patch: Partial<PiHappyMetadataPatch>,
): HappySessionMetadata {
  const merged: HappySessionMetadata = { ...metadata, ...patch };
  for (const key of MODEL_METADATA_KEYS) {
    if (patch[key] === undefined) {
      delete merged[key];
    }
  }
  return merged;
}

/**
 * Republish the model fields (model_select, thinking_level_select). Skipped when
 * the published values already match, which is the usual case for the second of
 * the two events a model switch fires. `pi` and `ctx` are read here, once, from
 * the caller's live handler arguments and are not kept.
 */
export async function syncModelMetadata(
  client: HappySessionClientLike,
  pi: Pick<PiExtensionApiLike, 'getThinkingLevel'>,
  ctx: Pick<PiHappyExtensionContext, 'model' | 'modelRegistry' | 'scopedModels'>,
): Promise<void> {
  const patch = collectModelMetadata(pi, ctx);
  const published = client.getMetadata();
  const unchanged = MODEL_METADATA_KEYS.every(
    key => JSON.stringify(published[key]) === JSON.stringify(patch[key]),
  );
  if (unchanged) {
    return;
  }

  await client.updateMetadata(
    metadata => applyMetadataPatch(metadata, patch),
    { budgetMs: MODEL_METADATA_BUDGET_MS },
  );
}

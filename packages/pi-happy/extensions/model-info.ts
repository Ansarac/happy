import type { PiHappyModelLike, PiHappyThinkingLevel } from './types';

/** pi's thinking levels, lowest to highest (pi-agent-core `ThinkingLevel`). */
export const THINKING_LEVELS: readonly PiHappyThinkingLevel[] = [
  'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
];

const THINKING_LEVEL_NAMES: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** Most models the phone is sent; keeps the encrypted metadata blob small. */
export const MAX_PUBLISHED_MODELS = 200;

export type HappyModelEntry = {
  code: string;
  value: string;
  providerName: string;
  contextWindow?: number;
  thinkingLevels: string[];
  defaultThinkingLevel: string;
};

export type HappyThoughtLevelEntry = {
  code: string;
  value: string;
};

export function isThinkingLevel(value: unknown): value is PiHappyThinkingLevel {
  return typeof value === 'string' && THINKING_LEVELS.includes(value);
}

export function thinkingLevelName(level: string): string {
  return THINKING_LEVEL_NAMES[level] ?? level;
}

/**
 * Levels a model supports. Mirrors pi-ai `getSupportedThinkingLevels` (kept local:
 * pi-ai is not a dependency of this package): a non-reasoning model only has
 * 'off'; `thinkingLevelMap[level] === null` removes a level; 'xhigh' and 'max'
 * exist only when the map lists them.
 */
export function getSupportedThinkingLevels(model: PiHappyModelLike): string[] {
  if (!model.reasoning) {
    return ['off'];
  }

  return THINKING_LEVELS.filter(level => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) {
      return false;
    }
    if (level === 'xhigh' || level === 'max') {
      return mapped !== undefined;
    }
    return true;
  });
}

/**
 * The level pi settles on when asked for `level` with this model: the level
 * itself when supported, else the nearest higher supported one, else the nearest
 * lower one. Mirrors pi-ai `clampThinkingLevel` (kept local, see above).
 */
export function clampThinkingLevel(model: PiHappyModelLike, level: string): string {
  const supported = getSupportedThinkingLevels(model);
  if (supported.includes(level)) {
    return level;
  }

  const requested = THINKING_LEVELS.indexOf(level);
  if (requested === -1) {
    return supported[0] ?? 'off';
  }
  for (let i = requested; i < THINKING_LEVELS.length; i += 1) {
    if (supported.includes(THINKING_LEVELS[i])) {
      return THINKING_LEVELS[i];
    }
  }
  for (let i = requested - 1; i >= 0; i -= 1) {
    if (supported.includes(THINKING_LEVELS[i])) {
      return THINKING_LEVELS[i];
    }
  }
  return supported[0] ?? 'off';
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** `provider/id`, the code the app shows and sends back; undefined for a model without both. */
export function modelCode(model: PiHappyModelLike | undefined): string | undefined {
  if (!model || !nonEmptyString(model.provider) || !nonEmptyString(model.id)) {
    return undefined;
  }
  return `${model.provider}/${model.id}`;
}

export function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : undefined;
}

export function buildModelEntry(
  model: PiHappyModelLike,
  currentLevel: string | undefined,
): HappyModelEntry | undefined {
  const code = modelCode(model);
  if (!code) {
    return undefined;
  }

  const levels = getSupportedThinkingLevels(model);
  const contextWindow = positiveInt(model.contextWindow);

  return {
    code,
    value: nonEmptyString(model.name) ? model.name : model.id!,
    providerName: model.provider!,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    thinkingLevels: levels,
    defaultThinkingLevel: currentLevel !== undefined && levels.includes(currentLevel) ? currentLevel : levels[0],
  };
}

/**
 * Models the phone may pick: the available ones, narrowed to `--models` when that
 * is set, capped at {@link MAX_PUBLISHED_MODELS}. The current model is always in
 * the list.
 */
export function selectablePiModels(
  available: readonly PiHappyModelLike[],
  scoped: readonly { model: PiHappyModelLike }[] | undefined,
  current: PiHappyModelLike | undefined,
): PiHappyModelLike[] {
  const scopedCodes = new Set(
    (scoped ?? []).map(entry => modelCode(entry.model)).filter((code): code is string => !!code),
  );

  const currentCode = modelCode(current);
  const seen = new Set<string>();
  const unique: PiHappyModelLike[] = [];
  for (const model of available) {
    const code = modelCode(model);
    if (!code || seen.has(code) || (scopedCodes.size > 0 && !scopedCodes.has(code))) {
      continue;
    }
    seen.add(code);
    unique.push(model);
  }

  if (currentCode && current && !seen.has(currentCode)) {
    unique.unshift(current);
  }

  if (unique.length <= MAX_PUBLISHED_MODELS) {
    return unique;
  }

  const capped = unique.slice(0, MAX_PUBLISHED_MODELS);
  if (currentCode && !capped.some(model => modelCode(model) === currentCode)) {
    capped[capped.length - 1] = current!;
  }
  return capped;
}

export function buildModelCatalog(
  available: readonly PiHappyModelLike[],
  scoped: readonly { model: PiHappyModelLike }[] | undefined,
  current: PiHappyModelLike | undefined,
  currentLevel: string | undefined,
): HappyModelEntry[] {
  return selectablePiModels(available, scoped, current)
    .map(model => buildModelEntry(model, currentLevel))
    .filter((entry): entry is HappyModelEntry => !!entry);
}

export function buildThoughtLevels(model: PiHappyModelLike): HappyThoughtLevelEntry[] {
  return getSupportedThinkingLevels(model).map(level => ({ code: level, value: thinkingLevelName(level) }));
}

/** The model a phone-sent code names, among the models pi has auth for. */
export function findModelByCode(
  available: readonly PiHappyModelLike[],
  code: string,
): PiHappyModelLike | undefined {
  return available.find(model => modelCode(model) === code);
}

/**
 * Context window of the model that produced an assistant message. That is
 * `ctx.model` unless the model was switched since (the message names its own
 * provider and id), in which case the registry is asked.
 */
export function contextWindowForMessage(
  message: { provider?: unknown; model?: unknown },
  ctx: { model?: PiHappyModelLike; modelRegistry?: { getAvailable(): readonly PiHappyModelLike[] } },
): number | undefined {
  const current = ctx.model;
  const sameModel = !!current && (
    typeof message.model !== 'string'
    || current.id === undefined
    || (current.id === message.model && (typeof message.provider !== 'string' || current.provider === message.provider))
  );
  if (sameModel) {
    return positiveInt(current!.contextWindow);
  }

  try {
    const found = ctx.modelRegistry?.getAvailable()
      .find(model => model.id === message.model && model.provider === message.provider);
    return positiveInt(found?.contextWindow);
  } catch {
    return undefined;
  }
}

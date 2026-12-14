import { ValidationError } from './errors.ts';

/** Size limits (spec §7-1). All byte sizes are UTF-8 bytes. */
export interface Limits {
  maxFileBytes: number;
  warnFileBytes: number;
  maxItemBytes: number;
  maxFilesPerItem: number;
  maxFrontmatterBytes: number;
  maxTagsPerItem: number;
  maxAliasesPerTarget: number;
  maxRequestBytes: number;
}

const KiB = 1024;
const MiB = 1024 * KiB;

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxFileBytes: 1 * MiB,
  warnFileBytes: 256 * KiB,
  maxItemBytes: 5 * MiB,
  maxFilesPerItem: 100,
  maxFrontmatterBytes: 64 * KiB,
  maxTagsPerItem: 32,
  maxAliasesPerTarget: 16,
  maxRequestBytes: 6 * MiB,
});

const ENV_KEYS: Record<keyof Limits, string> = {
  maxFileBytes: 'HCS_MAX_FILE_BYTES',
  warnFileBytes: 'HCS_WARN_FILE_BYTES',
  maxItemBytes: 'HCS_MAX_ITEM_BYTES',
  maxFilesPerItem: 'HCS_MAX_FILES_PER_ITEM',
  maxFrontmatterBytes: 'HCS_MAX_FRONTMATTER_BYTES',
  maxTagsPerItem: 'HCS_MAX_TAGS_PER_ITEM',
  maxAliasesPerTarget: 'HCS_MAX_ALIASES',
  maxRequestBytes: 'HCS_MAX_REQUEST_BYTES',
};

/** Reads limit overrides from `HCS_MAX_*` / `HCS_WARN_FILE_BYTES` environment variables. */
export function loadLimits(env: Record<string, string | undefined> = process.env): Limits {
  const limits: Limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(ENV_KEYS) as (keyof Limits)[]) {
    const name = ENV_KEYS[key];
    const raw = env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
    limits[key] = value;
  }
  return limits;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Checks per-file and per-item limits for one revision. Returns warnings for large (but allowed) files. */
export function checkRevisionSize(files: readonly { path: string; body: string }[], limits: Limits): string[] {
  if (files.length > limits.maxFilesPerItem) {
    throw new ValidationError('limit_exceeded', `an item may have at most ${limits.maxFilesPerItem} files`);
  }
  const warnings: string[] = [];
  let total = 0;
  for (const file of files) {
    const size = utf8Bytes(file.body);
    if (size > limits.maxFileBytes) {
      throw new ValidationError('limit_exceeded', `${file.path}: file exceeds ${limits.maxFileBytes} bytes`);
    }
    if (size > limits.warnFileBytes) warnings.push(`${file.path}: file is larger than ${limits.warnFileBytes} bytes`);
    total += size;
  }
  if (total > limits.maxItemBytes) {
    throw new ValidationError('limit_exceeded', `item exceeds ${limits.maxItemBytes} bytes in total`);
  }
  return warnings;
}

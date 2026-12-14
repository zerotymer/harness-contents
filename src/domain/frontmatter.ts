import { isMap, isScalar, isSeq, parseDocument, type Scalar } from 'yaml';
import { ValidationError } from '../storage/errors.ts';
import { utf8Bytes } from '../storage/limits.ts';

/** The attributes of one md document (spec §4-1). */
export interface Frontmatter {
  /** Whether the document starts with a frontmatter block. */
  present: boolean;
  /** Free attributes: every frontmatter key except `tags` and `version`. */
  attributes: Record<string, unknown>;
  /** Fixed attribute `tags` (not yet normalized). */
  tags: string[];
  /** Fixed attribute `version` as written (not yet normalized), or null. */
  version: string | null;
}

const FIXED_KEYS = new Set(['tags', 'version']);

function invalid(message: string): ValidationError {
  return new ValidationError('invalid_frontmatter', message);
}

/**
 * Splits off a leading `---` frontmatter block (closed by `---` or `...`). Returns null when the document
 * has none. An opened but unclosed block is an error.
 */
export function extractFrontmatter(body: string): string | null {
  const text = body.startsWith('﻿') ? body.slice(1) : body;
  // CRLF documents are read as LF: a stray \r confuses the YAML parser after flow collections.
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines[0]?.trimEnd() !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] as string).trimEnd();
    if (line === '---' || line === '...') return lines.slice(1, i).join('\n');
  }
  throw invalid('frontmatter is not closed with "---"');
}

/** The scalar as written, so `version: 1.10` stays "1.10" instead of the number 1.1. */
function scalarText(node: Scalar): string | null {
  if (node.value === null || node.value === undefined) return null;
  if (typeof node.value === 'string') return node.value;
  if (typeof node.source === 'string') return node.source;
  return String(node.value);
}

/** Parses the YAML frontmatter of an md document and separates the fixed attributes from the free ones. */
export function parseFrontmatter(body: string, maxBytes: number): Frontmatter {
  const yamlText = extractFrontmatter(body);
  if (yamlText === null) return { present: false, attributes: {}, tags: [], version: null };
  if (utf8Bytes(yamlText) > maxBytes) {
    throw new ValidationError('limit_exceeded', `frontmatter exceeds ${maxBytes} bytes`);
  }
  const doc = parseDocument(yamlText, { schema: 'core', stringKeys: true, uniqueKeys: true, prettyErrors: false });
  const [error] = doc.errors;
  if (error) throw invalid(`frontmatter is not valid YAML: ${error.message}`);
  const root = doc.contents;
  if (root === null || (isScalar(root) && (root.value === null || root.value === undefined))) {
    return { present: true, attributes: {}, tags: [], version: null };
  }
  if (!isMap(root)) throw invalid('frontmatter must be a mapping of keys to values');

  const plain = doc.toJS({ maxAliasCount: 100 }) as Record<string, unknown>;
  let tags: string[] = [];
  let version: string | null = null;
  const attributes: Record<string, unknown> = {};
  for (const pair of root.items) {
    const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
    const value = pair.value;
    if (key === 'tags') {
      if (value === null || (isScalar(value) && (value.value === null || value.value === undefined))) {
        tags = [];
      } else if (isScalar(value)) {
        tags = [scalarText(value) as string];
      } else if (isSeq(value)) {
        tags = value.items.map((entry) => {
          const text = isScalar(entry) ? scalarText(entry) : null;
          if (text === null) throw invalid('"tags" must be a list of strings');
          return text;
        });
      } else {
        throw invalid('"tags" must be a list of strings');
      }
    } else if (key === 'version') {
      if (value !== null && !isScalar(value)) throw invalid('"version" must be a single value such as 1.2.0');
      version = value === null ? null : scalarText(value);
    } else if (!FIXED_KEYS.has(key)) {
      attributes[key] = toJson(plain[key]);
    }
  }
  return { present: true, attributes, tags, version };
}

/** Normalizes a parsed value to what JSON can hold (attributes are stored as JSON). */
function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value) ?? 'null');
}

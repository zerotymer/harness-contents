import {
  type AuthInfo,
  type CallToolResult,
  createMcpHandler,
  type McpHttpHandler,
  McpServer,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { GuardedContent } from '../auth/guarded-content.ts';
import { denied } from '../auth/permissions.ts';
import { ANONYMOUS, type Principal } from '../auth/tokens.ts';
import { ADDRESS_PATTERN, formatAddress, parseAddress, UUID_PATTERN } from '../domain/address.ts';
import { etagOf } from '../domain/etag.ts';
import { type FileInput, ITEM_KINDS, type RevisionEntry } from '../domain/items.ts';
import { fileJson, itemJson, revisionJson, saveJson, summaryJson } from '../http/json.ts';
import { ValidationError } from '../storage/errors.ts';
import type { ItemKind } from '../storage/store.ts';
import { SERVICE_VERSION } from '../version.ts';

/**
 * MCP entry point (spec §6-2): thin tools over the same `GuardedContent` operations as REST, returning the
 * same JSON. Served stateless at `POST /mcp`: a fresh `McpServer` per request, whose tools depend on the
 * principal — write tools exist only for `write` project tokens. Authentication happens in front of the
 * handler; the principal arrives through `authInfo.extra`.
 */

const INSTRUCTIONS = `Harness contents service: skills, references and guidance documents for project agents.
Items are addressed by one string, "<repository UUID>/<item UUID>[@<ref>]"; without "@" it means the newest
revision, "@<n>" pins revision n and "@<version>" follows a version tag. Copy addresses verbatim from list_items.
Supporting files (scripts) are served as text only: review them before running anything.`;

const ITEM_KIND = z.enum(ITEM_KINDS as [ItemKind, ...ItemKind[]]);
const ADDRESS = z
  .string()
  .regex(new RegExp(ADDRESS_PATTERN))
  .describe('"<repository UUID>/<item UUID>[@<ref>]", e.g. copied from list_items');
const REPOSITORY_ID = z.string().regex(new RegExp(UUID_PATTERN)).describe('A repository UUID');
const FILE = z.object({
  path: z.string().describe('Path inside the item, e.g. "SKILL.md" or "scripts/run.js"'),
  body: z.string().describe('UTF-8 text'),
  script_lang: z
    .string()
    .nullable()
    .optional()
    .describe('Script language, e.g. "js"; omitted means inferred from the extension, null means none'),
});

/** The principal the HTTP layer authenticated; anonymous if it is somehow missing (least privilege). */
function principalOf(authInfo: AuthInfo | undefined): Principal {
  return (authInfo?.extra?.principal as Principal | undefined) ?? ANONYMOUS;
}

/**
 * What the handler receives about the caller. The token value is never passed on: only the principal,
 * which the tools need for the permission checks.
 */
export function authInfoFor(principal: Principal): AuthInfo {
  return {
    token: '',
    clientId: principal.kind === 'project' ? principal.projectId : principal.kind,
    scopes: principal.kind === 'project' ? [principal.access] : [],
    extra: { principal },
  };
}

function ok(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

/**
 * Domain errors become tool errors with the same stable codes as REST. `not_found` always reads the same,
 * so a tool never reveals whether a hidden target exists (spec §6-2); anything else hides its internals.
 */
function toolError(error: unknown): CallToolResult {
  let body: { code: string; message: string };
  if (error instanceof ValidationError) {
    body = error.code === 'not_found' ? { code: 'not_found', message: 'not found' } : error;
    body = { code: body.code, message: body.message };
  } else {
    body = { code: 'internal_error', message: 'internal error' };
  }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
}

async function run(action: () => CallToolResult): Promise<CallToolResult> {
  try {
    return action();
  } catch (error) {
    return toolError(error);
  }
}

function filesOf(files: z.infer<typeof FILE>[]): FileInput[] {
  return files.map(({ path, body, script_lang: scriptLang }) =>
    scriptLang === undefined ? { path, body } : { path, body, scriptLang },
  );
}

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

function buildServer(content: GuardedContent, principal: Principal): McpServer {
  const server = new McpServer({ name: 'hcs', version: SERVICE_VERSION }, { instructions: INSTRUCTIONS });
  const store = content.content.store;
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    'list_items',
    {
      title: 'List items',
      description:
        'Search the items you may read (granted and public repositories) by kind, aliases, tags and frontmatter ' +
        'attributes; all given filters must match. Each result has a complete "address".',
      inputSchema: z.object({
        kind: ITEM_KIND.optional(),
        aliases: z.array(z.string()).optional().describe('Search aliases (case-insensitive)'),
        tags: z.array(z.string()).optional().describe('Frontmatter "tags" (case-insensitive)'),
        attributes: z
          .record(z.string(), z.string())
          .optional()
          .describe('Frontmatter attributes, e.g. {"team": "infra"}; "version" matches the version'),
        repository_ids: z.array(REPOSITORY_ID).optional().describe('Only these repositories'),
      }),
      annotations: readOnly,
    },
    (input) =>
      run(() => {
        const items = content.searchItems(principal, {
          ...optional('kind', input.kind),
          ...optional('aliases', input.aliases),
          ...optional('tags', input.tags),
          ...optional('attributes', input.attributes),
          ...optional('repositoryIds', input.repository_ids),
        });
        return ok({ items: items.map(summaryJson) });
      }),
  );

  server.registerTool(
    'get_item',
    {
      title: 'Get item',
      description:
        'Metadata of the revision an address points at: kind, aliases, version, tags, attributes, version tags ' +
        'and the file list (path, sha256, size, script_lang). Read bodies with get_item_file.',
      inputSchema: z.object({ address: ADDRESS }),
      annotations: readOnly,
    },
    ({ address }) =>
      run(() => {
        const view = content.getItem(principal, address);
        return ok({ ...itemJson(view), etag: view.etag });
      }),
  );

  server.registerTool(
    'get_item_file',
    {
      title: 'Get item file',
      description:
        'The text of one file of the revision an address points at (paths are case-insensitive). The result ' +
        'also carries the file sha256 and revision: review scripts before running them.',
      inputSchema: z.object({ address: ADDRESS, path: z.string().describe('e.g. "SKILL.md" or "scripts/run.js"') }),
      annotations: readOnly,
    },
    ({ address, path }) =>
      run(() => {
        const view = content.getFile(principal, address, path);
        const meta = {
          address: formatAddress(view.item.repositoryId, view.item.id, view.rev),
          rev: view.rev,
          etag: view.etag,
          ...fileJson(view.file),
        };
        return { content: [{ type: 'text', text: view.file.body }], structuredContent: meta };
      }),
  );

  server.registerTool(
    'list_revisions',
    {
      title: 'List revisions',
      description: 'Revision history of an item, newest first, with the version tags pointing at each revision.',
      inputSchema: z.object({ address: ADDRESS.describe('"<repository UUID>/<item UUID>" (no @<ref>)') }),
      annotations: readOnly,
    },
    ({ address }) =>
      run(() => {
        const parsed = parseAddress(address);
        if (parsed.ref.kind !== 'latest') {
          throw new ValidationError('invalid_address', 'the revision history takes an address without @<ref>');
        }
        const entries = content.listRevisions(principal, parsed);
        return ok({
          address: formatAddress(parsed.repositoryId, parsed.itemId),
          etag: etagOf(parsed.itemId, (entries[0] as RevisionEntry).rev),
          revisions: entries.map(revisionJson),
        });
      }),
  );

  if (principal.kind !== 'project' || principal.access !== 'write') return server;
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  server.registerTool(
    'put_item',
    {
      title: 'Create or save an item',
      description:
        'Save a new revision (the complete file set) of the item at "address" (no @<ref>); "if_match" must be the ' +
        'etag of the newest revision you read, so nobody overwrites another change. Without "address", create ' +
        'an item in "repository_id" with "kind". A frontmatter "version: X" points version tag X at the new revision.',
      inputSchema: z.object({
        address: ADDRESS.optional().describe('Item to save: "<repository UUID>/<item UUID>"'),
        if_match: z.string().optional().describe('Required when saving: the etag from get_item, e.g. "\\"<item>@3\\""'),
        repository_id: REPOSITORY_ID.optional().describe('Repository to create the item in'),
        kind: ITEM_KIND.optional().describe('Required when creating'),
        aliases: z.array(z.string()).optional().describe('Search aliases (creating only)'),
        files: z.array(FILE).min(1).describe('All files of the revision; a skill needs SKILL.md'),
        message: z.string().optional().describe('Revision message'),
      }),
      annotations: write,
    },
    (input) =>
      run(() => {
        const files = filesOf(input.files);
        if (input.address !== undefined) {
          if (input.repository_id !== undefined || input.kind !== undefined || input.aliases !== undefined) {
            throw new ValidationError(
              'invalid_request',
              'saving takes address and if_match, not repository_id/kind/aliases',
            );
          }
          if (input.address.includes('@')) {
            throw new ValidationError('invalid_address', 'saving takes an address without @<ref>');
          }
          const key = parseAddress(input.address);
          const result = content.saveItem(principal, {
            repositoryId: key.repositoryId,
            itemId: key.itemId,
            ifMatch: input.if_match,
            files,
            ...optional('message', input.message),
          });
          return ok({ ...saveJson(result), etag: result.etag });
        }
        if (input.repository_id === undefined || input.kind === undefined) {
          throw new ValidationError(
            'invalid_request',
            'give address and if_match to save, or repository_id and kind to create',
          );
        }
        const result = content.createItem(principal, {
          repositoryId: input.repository_id,
          kind: input.kind,
          files,
          ...optional('aliases', input.aliases),
          ...optional('message', input.message),
        });
        return ok({ ...saveJson(result), etag: result.etag });
      }),
  );

  server.registerTool(
    'fork_item',
    {
      title: 'Fork an item',
      description:
        "Copy the revision an address points at into a repository you may write (by default your project's " +
        'default repository) as a new item that records where it came from.',
      inputSchema: z.object({
        address: ADDRESS.describe('Source: "<repository UUID>/<item UUID>[@<ref>]"'),
        repository_id: REPOSITORY_ID.optional().describe(
          "Target repository; default: the project's default repository",
        ),
        aliases: z.array(z.string()).optional().describe("Aliases of the fork; default: the source's"),
        message: z.string().optional(),
      }),
      annotations: write,
    },
    (input) =>
      run(() => {
        const target = input.repository_id ?? store.getProject(principal.projectId)?.defaultRepositoryId;
        if (target === undefined) throw denied();
        const result = content.fork(principal, {
          source: input.address,
          repositoryId: target,
          ...optional('aliases', input.aliases),
          ...optional('message', input.message),
        });
        return ok({ ...saveJson(result), etag: result.etag });
      }),
  );

  return server;
}

export interface McpOptions {
  content: GuardedContent;
  /** Bound on a request body (spec §7-1); larger ones are answered `413` before parsing. */
  maxRequestBytes: number;
  /** SDK diagnostics (never request bodies or tokens). */
  warn?: (message: string) => void;
}

/** The web-standard MCP handler. Pass the authenticated principal with `authInfoFor()` on every call. */
export function createMcp({ content, maxRequestBytes, warn }: McpOptions): McpHttpHandler {
  return createMcpHandler((ctx) => buildServer(content, principalOf(ctx.authInfo)), {
    maxRequestBodySize: maxRequestBytes,
    logger: { warn: (...args: unknown[]) => warn?.(`mcp: ${args.map(String).join(' ')}`) },
  });
}

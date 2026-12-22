import type { ItemSummary, ItemView, RevisionEntry, SaveResult } from '../domain/items.ts';
import type { RevisionFile } from '../storage/store.ts';

/**
 * JSON shapes shared by the REST API and the MCP tools, so both entry points return the same data
 * (snake_case field names as in spec §4 and §6-1). Revision author token ids are never exposed.
 */

export const fileJson = (file: RevisionFile) => ({
  path: file.path,
  sha256: file.sha256,
  size: file.size,
  script_lang: file.scriptLang,
});

export function itemJson(view: ItemView) {
  const { item, revision } = view;
  return {
    address: view.address,
    resolved_address: view.resolvedAddress,
    repository_id: item.repositoryId,
    item_id: item.id,
    kind: item.kind,
    aliases: item.aliases,
    forked_from: item.forkedFrom
      ? { repository_id: item.forkedFrom.repositoryId, item_id: item.forkedFrom.itemId, rev: item.forkedFrom.rev }
      : null,
    created_at: item.createdAt,
    rev: revision.rev,
    version: revision.version,
    tags: revision.tags,
    attributes: revision.attributes,
    message: revision.message,
    revised_at: revision.createdAt,
    version_tags: view.versionTags.map((tag) => ({ name: tag.name, rev: tag.rev })),
    files: revision.files.map(fileJson),
  };
}

export const summaryJson = (summary: ItemSummary) => ({
  address: summary.address,
  repository_id: summary.repositoryId,
  item_id: summary.itemId,
  kind: summary.kind,
  rev: summary.rev,
  version: summary.version,
  aliases: summary.aliases,
});

export const revisionJson = (entry: RevisionEntry) => ({
  rev: entry.rev,
  version: entry.version,
  message: entry.message,
  created_at: entry.createdAt,
  version_tags: entry.versionTags,
});

export const saveJson = (result: SaveResult) => ({
  address: result.address,
  repository_id: result.item.repositoryId,
  item_id: result.item.id,
  rev: result.revision.rev,
  version: result.revision.version,
  version_tag: result.versionTag ? { name: result.versionTag.name, previous_rev: result.versionTag.previousRev } : null,
  files: result.revision.files.map(fileJson),
  warnings: result.warnings,
});

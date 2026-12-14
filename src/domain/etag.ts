/**
 * ETags identify a revision (spec §4-2): `"<item UUID>@<rev>"`. The same revision has the same ETag
 * whichever ref (`latest`, a version tag or the number) was used to reach it.
 */
export function etagOf(itemId: string, rev: number): string {
  return `"${itemId}@${rev}"`;
}

function entityTags(header: string): string[] {
  return header
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * `If-Match` uses strong comparison (RFC 9110 §13.1.1): weak tags never match. `*` is not accepted here,
 * because writes must name the revision they were based on so nobody overwrites another change.
 */
export function ifMatchSatisfied(header: string, current: string): boolean {
  return entityTags(header).some((tag) => tag === current);
}

/** `If-None-Match` uses weak comparison; `*` matches any existing revision. True means "not modified". */
export function ifNoneMatchHit(header: string, current: string): boolean {
  return entityTags(header).some((tag) => tag === '*' || tag.replace(/^W\//, '') === current);
}

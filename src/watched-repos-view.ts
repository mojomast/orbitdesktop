// Presentation for the watched-repo status rows returned by a refresh.

// The CI facts the validator proves: conclusion only. The API may also send a
// status, but nothing here reads it, so it is not promised.
export interface ValidatedWatchedRepoCi {
  conclusion: string | null;
}

// Exactly what refreshResponseRows proves before it hands a row on. A failed
// row promises only its repo and ok: false; the success fields are promised,
// and validated, only after narrowing on ok: true. Other wire keys may be
// present but are neither promised nor read.
export type ValidatedWatchedRepoRow =
  | { repo: string; ok: true; defaultBranch: string; openPrs: number; ci?: ValidatedWatchedRepoCi | null }
  | { repo: string; ok: false };

export interface WatchedRepoStatusRow {
  repo: string;
  state: 'ok' | 'unavailable';
  detail: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidCi(ci: unknown): boolean {
  if (ci === undefined || ci === null) return true;
  return isPlainObject(ci) && (ci.conclusion === null || typeof ci.conclusion === 'string');
}

function isValidRow(row: unknown): boolean {
  if (!isPlainObject(row)) return false;
  if (typeof row.repo !== 'string' || !row.repo || typeof row.ok !== 'boolean') return false;
  if (!row.ok) return true;
  const count = row.openPrs;
  return typeof row.defaultBranch === 'string' && row.defaultBranch.length > 0
    && typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 100
    && isValidCi(row.ci);
}

// The rows of a refresh response, or null when the response or any one of its
// entries is malformed: a malformed response renders no rows at all.
export function refreshResponseRows(data: unknown): ValidatedWatchedRepoRow[] | null {
  if (!isPlainObject(data) || data.ok !== true || !Array.isArray(data.rows)) return null;
  // Every entry passed isValidRow, so the rows carry at least the fields that
  // type names; anything else on the wire stays opaque and unread.
  return data.rows.every(isValidRow) ? (data.rows as ValidatedWatchedRepoRow[]) : null;
}

export function repoStatusRows(rows: readonly ValidatedWatchedRepoRow[]): WatchedRepoStatusRow[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.map(row => {
    const unavailable = 'Could not refresh this repository.';
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return { repo: '', state: 'unavailable', detail: unavailable };
    if (typeof row.repo !== 'string' || !row.repo) return { repo: '', state: 'unavailable', detail: unavailable };
    const repo = row.repo;
    if (typeof row.ok !== 'boolean' || !row.ok) return { repo, state: 'unavailable', detail: unavailable };
    if (!Number.isInteger(row.openPrs) || row.openPrs < 0 || row.openPrs > 100) return { repo, state: 'unavailable', detail: unavailable };
    const branch = typeof row.defaultBranch === 'string' && row.defaultBranch ? row.defaultBranch : 'unknown branch';
    const conclusion = row.ci && row.ci.conclusion ? row.ci.conclusion : 'unknown';
    const count = row.openPrs;
    const capped = count === 100;
    const suffix = capped ? '+' : '';
    const plural = count === 1 && !capped ? ' PR' : ' PRs';
    return {
      repo,
      state: 'ok',
      detail: `${branch} · CI ${conclusion} · ${count}${suffix} open${plural}`,
    };
  });
}

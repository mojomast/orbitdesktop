// Presentation for the watched-repo status rows returned by a refresh.

export interface WatchedRepoCi {
  status: string;
  conclusion: string | null;
}

export interface WatchedRepoRow {
  repo: string;
  ok: boolean;
  defaultBranch?: string;
  pushedAt?: string | null;
  ci?: WatchedRepoCi | null;
  openPrs?: number;
  openPrsCapped?: boolean;
  error?: string;
}

export interface WatchedRepoStatusRow {
  repo: string;
  state: 'ok' | 'unavailable';
  detail: string;
}

export function repoStatusRows(rows: readonly WatchedRepoRow[]): WatchedRepoStatusRow[] {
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

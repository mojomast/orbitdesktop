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
    if (!row?.ok) return { repo: row?.repo ?? '', state: 'unavailable', detail: 'Could not refresh this repository.' };
    if (!Number.isInteger(row.openPrs) || row.openPrs < 0) return { repo: row.repo ?? '', state: 'unavailable', detail: 'Could not refresh this repository.' };
    const branch = row.defaultBranch || 'unknown branch';
    const conclusion = row.ci && row.ci.conclusion ? row.ci.conclusion : 'unknown';
    const count = row.openPrs;
    const suffix = row.openPrsCapped ? '+' : '';
    const plural = count === 1 && !row.openPrsCapped ? ' PR' : ' PRs';
    return {
      repo: row.repo,
      state: 'ok',
      detail: `${branch} · CI ${conclusion} · ${count}${suffix} open${plural}`,
    };
  });
}

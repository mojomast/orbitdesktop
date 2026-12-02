# GitHub picker review: PR #27

Reviewed `96916aa` (#25), `104c3e3` (#26), `7c5103d` (#27) and the #30 boundary against baseline `9cb894b`. Use the difference **#25 head → #27 head** to isolate the picker. The registry, adapter docs, zero-agent boot, first-run wizard, quickstart and container smoke were already present; importing the entire #27 branch would duplicate them. The signed evidence model, panel and owner route were also already present. #30 documents per-job evidence versus campaign closeout.

| F12 | Fetched PR | Local candidate |
| --- | --- | --- |
| AC-001 optional | Skippable wizard; status is local. | Manual names, Settings and Minimal install remain usable without GitHub. |
| AC-002 credential storage | Private token plus an unnecessary account metadata file. Invalid endpoint configuration silently fell back to github.com. | Only the private token is retained. Invalid endpoint configuration fails closed. Status returns connection flags. |
| AC-003 masking and removal | Masked input and disconnect, but a pending verification could restore the token after disconnect. | Late responses are fenced; removal and rejected re-authentication leave no credential file. Local disconnect is distinct from issuer revocation. |
| AC-004 selection | Empty config and explicit picks, but PR description promises observability and shares repo names with setup. | Only chosen names persist for owner review. No collectors, setup-agent disclosure, or implicit tracking. |
| AC-005 actionable failures | Denied/expired/rejected responses handled; upstream throttling not distinguished and the UI polled automatically. | Explicit code check; separate rate-limit, denial, expiry and rejected-token messages. |
| AC-006 offline | In-process and loopback stubs. | These are retained; the Chromium smoke also uses a loopback GitHub stub and disposable Orbit. |

The proposed device flow requested `repo read:org`. The local version requests no extra scopes; private names can instead be entered manually or selected with a fine-grained metadata-only token. The picker projects repository names only, takes at most the first page, and never fetches repository content. This is a local review result, not approval of the original PR. See [Config](CONFIG.md#github-and-repository-preferences) and [Quick start](QUICKSTART.md) for the user-facing contract.

Watched-repository status (default branch, latest CI run and open pull requests) is fetched only by an explicit `POST /api/settings/repos/refresh` (with the onboarding alias `POST /api/onboarding/repos/refresh`). Opening setup, reading or saving the watched list, and connecting or disconnecting GitHub never fetch status. The route is POST-only; an empty list or a disconnected account makes no GitHub call. No background poll or automatic retry runs. Each repository is read with `GET /repos/{repo}`, its default branch is then used for `GET /repos/{repo}/actions/runs?branch=<default_branch>&per_page=1`, and open pull requests come from `GET /repos/{repo}/pulls?state=open&per_page=100`. Rows fail soft and the token is never echoed. A full first page of 100 open pull requests is presented as `100+`.

# claude-delegate

Serveur MCP qui permet à une session Claude (Desktop) de déléguer une tâche à une seconde session
Claude Code (`claude -p`), sur un autre compte Claude, en direct ou en job d'arrière-plan.

## Outils

- `ask_claude_code(prompt, cwd?, session_id?, model?)` : réponse directe (tâche de moins de 10 minutes).
- `start_claude_code_job(prompt, cwd?, session_id?, label?, model?)` : job détaché, rend un `job_id`.
- `get_claude_code_job(job_id, wait_seconds?)`, `list_claude_code_jobs`, `cancel_claude_code_job(job_id)`.
- `claude_code_account` : compte utilisé par la seconde session.

`model` : `sonnet` par défaut (ou `CLAUDE_DELEGATE_MODEL`), pour ne pas vider le forfait avec Opus.

## Configuration (variables d'environnement)

| Variable | Rôle | Défaut |
|---|---|---|
| `CLAUDE_BIN` | binaire `claude` | `claude` |
| `CLAUDE_DELEGATE_CWD` | dossier de travail par défaut | `$HOME` |
| `CLAUDE_DELEGATE_ALLOWED_TOOLS` | outils autorisés (liste séparée par des virgules) | lecture seule |
| `CLAUDE_DELEGATE_PERMISSION_MODE` | mode de permission | vide |
| `CLAUDE_DELEGATE_MODEL` | modèle par défaut | `sonnet` |
| `CLAUDE_DELEGATE_CONFIG_DIR` | dossier de config Claude Code de l'autre compte | compte du terminal |
| `CLAUDE_DELEGATE_JOBS_DIR` | sorties des jobs | `~/.claude-delegate/jobs` |
| `CLAUDE_DELEGATE_TIMEOUT_MS` | délai d'un appel direct | 600 000 |
| `CLAUDE_DELEGATE_JOB_TIMEOUT_MS` | durée max d'un job | 3 h |

## Tests

`npm test` (faux `claude`, sans quota).

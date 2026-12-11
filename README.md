# claude-delegate

Serveur MCP qui permet à une session Claude (Desktop) de déléguer une tâche à une seconde session
Claude Code (`claude -p`), sur un autre compte Claude, en direct ou en job d'arrière-plan.
Fonctionne sous macOS, Linux et Windows.

## Outils

- `ask_claude_code(prompt, cwd?, session_id?, model?, env_files?, env?, extra_allowed_tools?)` : réponse directe (tâche de moins de 10 minutes).
- `start_claude_code_job(prompt, cwd?, session_id?, label?, model?, env_files?, env?, extra_allowed_tools?)` : job détaché, rend un `job_id`.
- `get_claude_code_job(job_id, wait_seconds?)`, `list_claude_code_jobs`, `cancel_claude_code_job(job_id)`.
- `claude_code_account` : compte utilisé par la seconde session.

`model` : `sonnet` par défaut (ou `CLAUDE_DELEGATE_MODEL`), pour ne pas vider le forfait avec Opus.

## Jetons et outils par appel

Pas besoin de reconfigurer le serveur pour chaque client ou chaque jeton : la session appelante les passe à l'appel.

- `env_files` : `{ "NOM": "chemin du fichier" }`. Le serveur lit le fichier et donne son contenu à la seconde
  session dans la variable `NOM`. Le secret n'apparaît ni dans la conversation, ni dans la réponse, ni dans les
  fichiers du job (seuls les noms des variables sont notés).
- `env` : `{ "NOM": "valeur" }` pour des valeurs non secrètes.
- `extra_allowed_tools` : outils autorisés **en plus** de `CLAUDE_DELEGATE_ALLOWED_TOOLS`, pour cet appel seulement.

Les variables qui choisissent le compte ou le binaire (`CLAUDE_*`, `ANTHROPIC_*`, `PATH`, `HOME`, `NODE_OPTIONS`…)
sont refusées.

Exemple (lecture HubSpot avec un jeton en lecture seule) :

```json
{
  "prompt": "Liste les 10 dernières entreprises HubSpot avec : curl -s --variable %HUBSPOT_TOKEN --expand-header \"Authorization: Bearer {{HUBSPOT_TOKEN}}\" \"https://api.hubapi.com/crm/v3/objects/companies?limit=10\"",
  "env_files": { "HUBSPOT_TOKEN": "C:\\Users\\moi\\.edflex-hubspot-readonly-token" },
  "extra_allowed_tools": ["Bash(curl *)"]
}
```

### Utiliser le jeton sans `$` dans la commande

La seconde session refuse une commande qui contient `$HUBSPOT_TOKEN` : elle ne peut pas vérifier ce que la variable
deviendra avant de l'exécuter, donc la règle `Bash(curl *)` ne s'applique pas. Il faut que le programme lise lui-même
la variable. curl le fait depuis la version 8.3 :

```bash
curl -s --variable %HUBSPOT_TOKEN --expand-header "Authorization: Bearer {{HUBSPOT_TOKEN}}" "https://api.hubapi.com/..."
```

- `--variable %NOM` : curl lit la variable d'environnement `NOM` (le `%` veut dire « depuis l'environnement »).
- `--expand-header` : curl remplace `{{NOM}}` dans l'en-tête.

Le prompt délégué doit donner la commande sous cette forme. Ça évite de passer par `node -e`.

À savoir : `Bash(node *)` permet d'exécuter n'importe quel code (`node -e`). Ne le donner qu'à l'appel qui en a besoin.

## Configuration (variables d'environnement)

| Variable | Rôle | Défaut |
|---|---|---|
| `CLAUDE_BIN` | binaire `claude` | `claude` |
| `CLAUDE_DELEGATE_CWD` | dossier de travail par défaut | dossier personnel |
| `CLAUDE_DELEGATE_ALLOWED_TOOLS` | outils toujours autorisés (liste séparée par des virgules) | lecture seule |
| `CLAUDE_DELEGATE_PERMISSION_MODE` | mode de permission | vide |
| `CLAUDE_DELEGATE_MODEL` | modèle par défaut | `sonnet` |
| `CLAUDE_DELEGATE_CONFIG_DIR` | dossier de config Claude Code de l'autre compte | compte du terminal |
| `CLAUDE_DELEGATE_JOBS_DIR` | sorties des jobs | `~/.claude-delegate/jobs` |
| `CLAUDE_DELEGATE_TIMEOUT_MS` | délai d'un appel direct | 600 000 |
| `CLAUDE_DELEGATE_JOB_TIMEOUT_MS` | durée max d'un job | 3 h |

Sous Windows, donner le chemin complet de `claude.exe` dans `CLAUDE_BIN` : le processus qui lance le serveur
n'a pas toujours le même `PATH` que le terminal.

## Tests

`npm test` (faux `claude`, sans quota).

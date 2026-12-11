import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'];

export function loadConfig(env = process.env) {
  const list = env.CLAUDE_DELEGATE_ALLOWED_TOOLS;
  // Windows n'a pas HOME : USERPROFILE, puis le dossier personnel du système.
  const home = env.HOME || env.USERPROFILE || homedir();
  return {
    claudeBin: env.CLAUDE_BIN || 'claude',
    defaultCwd: env.CLAUDE_DELEGATE_CWD || home,
    allowedTools: list === undefined ? DEFAULT_TOOLS : splitTools(list),
    permissionMode: env.CLAUDE_DELEGATE_PERMISSION_MODE || '',
    // Modèle par défaut : sonnet, pour ne pas vider le forfait avec le modèle du terminal (Opus).
    model: env.CLAUDE_DELEGATE_MODEL || 'sonnet',
    timeoutMs: Number(env.CLAUDE_DELEGATE_TIMEOUT_MS) || 600_000,
    // Compte : dossier de config Claude Code de l'autre compte (CLAUDE_CONFIG_DIR). Vide = compte du terminal.
    configDir: env.CLAUDE_DELEGATE_CONFIG_DIR || '',
    jobsDir: env.CLAUDE_DELEGATE_JOBS_DIR || join(home, '.claude-delegate', 'jobs'),
    jobTimeoutMs: env.CLAUDE_DELEGATE_JOB_TIMEOUT_MS === undefined ? 3 * 3600_000 : Number(env.CLAUDE_DELEGATE_JOB_TIMEOUT_MS),
  };
}

const splitTools = (s) => s.split(',').map((t) => t.trim()).filter(Boolean);

// Outils de la seconde session : ceux du serveur, plus ceux demandés pour cet appel (sans doublon).
export function mergeTools(base = [], extra = []) {
  return [...new Set([...base, ...extra.map((t) => t.trim()).filter(Boolean)])];
}

// Variables qu'un appel ne peut pas fixer : elles choisissent le compte, le binaire ou le comportement de claude/node.
const PROTECTED = /^(CLAUDE|ANTHROPIC|CDEL)_|^(PATH|PATHEXT|NODE_OPTIONS|COMSPEC|SYSTEMROOT|HOME|USERPROFILE)$/i;
const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkName(name) {
  if (!VALID_NAME.test(name)) throw new Error(`Nom de variable invalide : ${name}`);
  if (PROTECTED.test(name)) throw new Error(`Variable réservée, non modifiable par appel : ${name}`);
}

// Variables propres à un appel. envFiles : { NOM: chemin } ; le serveur lit le fichier et passe son contenu
// (sans les blancs de fin). Le secret ne transite donc ni par la conversation ni par les journaux de l'appelant.
export function resolveCallEnv({ env = {}, envFiles = {} } = {}) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    checkName(name);
    out[name] = String(value);
  }
  for (const [name, path] of Object.entries(envFiles)) {
    checkName(name);
    if (!existsSync(path)) throw new Error(`Fichier introuvable pour ${name} : ${path}`);
    out[name] = readFileSync(path, 'utf8').replace(/\s+$/, '');
  }
  return out;
}

// Un claude en script .js (faux binaire des tests, installation npm) se lance avec node, sur tous les systèmes.
export function commandFor(claudeBin, args) {
  return /\.[cm]?js$/i.test(claudeBin) ? [process.execPath, [claudeBin, ...args]] : [claudeBin, args];
}

// Le prompt passe par stdin : pas de souci si il commence par « - » ou est très long.
export function buildArgs({ sessionId, allowedTools, permissionMode, model }) {
  const args = ['-p', '--output-format', 'json'];
  if (sessionId) args.push('--resume', sessionId);
  if (allowedTools?.length) args.push('--allowedTools', allowedTools.join(','));
  if (permissionMode) args.push('--permission-mode', permissionMode);
  if (model) args.push('--model', model);
  return args;
}

export function parseResult(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error(`Sortie JSON illisible de claude : ${stdout.slice(0, 500)}`);
  }
  const isError = Boolean(data.is_error);
  return {
    text: data.result ?? (isError ? `Erreur claude (${data.subtype ?? 'inconnue'})` : ''),
    sessionId: data.session_id ?? null,
    isError,
    costUsd: data.total_cost_usd ?? null,
  };
}

// Environnement du processus claude : l'autre compte via CLAUDE_CONFIG_DIR, sans hériter de la session appelante.
export function childEnvFor({ configDir, env = {} } = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.CLAUDECODE; // ne pas se croire dans une session Claude Code imbriquée
  delete childEnv.CLAUDE_CODE_ENTRYPOINT;
  if (configDir) childEnv.CLAUDE_CONFIG_DIR = configDir;
  return childEnv;
}

export function accountStatus({ claudeBin = 'claude', configDir, env = {} }) {
  return new Promise((resolve, reject) => {
    const [cmd, args] = commandFor(claudeBin, ['auth', 'status']);
    const child = spawn(cmd, args, { env: childEnvFor({ configDir, env }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', (e) => reject(new Error(`Impossible de lancer ${claudeBin} : ${e.message}`)));
    child.on('close', () => {
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`Statut du compte illisible : ${(err || out).slice(0, 500)}`)); }
    });
  });
}

export function runClaude({ claudeBin = 'claude', prompt, cwd, sessionId, allowedTools, permissionMode, model, configDir, timeoutMs = 600_000, env = {} }) {
  return new Promise((resolve, reject) => {
    if (cwd && !existsSync(cwd)) return reject(new Error(`Dossier introuvable : ${cwd}`));

    const childEnv = childEnvFor({ configDir, env });
    const [cmd, args] = commandFor(claudeBin, buildArgs({ sessionId, allowedTools, permissionMode, model }));
    const child = spawn(cmd, args, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }, timeoutMs);

    child.on('error', (err) => { clearTimeout(timer); reject(new Error(`Impossible de lancer ${claudeBin} : ${err.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`Timeout après ${timeoutMs} ms`));
      if (code !== 0) return reject(new Error(`claude a quitté avec le code ${code} : ${(stderr || stdout).slice(0, 1000)}`));
      try { resolve(parseResult(stdout)); } catch (e) { reject(e); }
    });

    child.stdin.end(prompt);
  });
}

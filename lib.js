import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'];

export function loadConfig(env = process.env) {
  const list = env.CLAUDE_DELEGATE_ALLOWED_TOOLS;
  return {
    claudeBin: env.CLAUDE_BIN || 'claude',
    defaultCwd: env.CLAUDE_DELEGATE_CWD || env.HOME,
    allowedTools: list === undefined ? DEFAULT_TOOLS : list.split(',').map((s) => s.trim()).filter(Boolean),
    permissionMode: env.CLAUDE_DELEGATE_PERMISSION_MODE || '',
    // Modèle par défaut : sonnet, pour ne pas vider le forfait avec le modèle du terminal (Opus).
    model: env.CLAUDE_DELEGATE_MODEL || 'sonnet',
    timeoutMs: Number(env.CLAUDE_DELEGATE_TIMEOUT_MS) || 600_000,
    // Compte : dossier de config Claude Code de l'autre compte (CLAUDE_CONFIG_DIR). Vide = compte du terminal.
    configDir: env.CLAUDE_DELEGATE_CONFIG_DIR || '',
    jobsDir: env.CLAUDE_DELEGATE_JOBS_DIR || join(env.HOME || '', '.claude-delegate', 'jobs'),
    jobTimeoutMs: env.CLAUDE_DELEGATE_JOB_TIMEOUT_MS === undefined ? 3 * 3600_000 : Number(env.CLAUDE_DELEGATE_JOB_TIMEOUT_MS),
  };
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
    const child = spawn(claudeBin, ['auth', 'status'], { env: childEnvFor({ configDir, env }), stdio: ['ignore', 'pipe', 'pipe'] });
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

    const child = spawn(claudeBin, buildArgs({ sessionId, allowedTools, permissionMode, model }), {
      cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'],
    });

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

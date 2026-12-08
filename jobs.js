// Jobs en arrière-plan : claude -p tourne détaché du serveur MCP, ses sorties vont dans un dossier par job.
// Rien ne dépend de la durée d'attente d'un appel d'outil, et un job survit à un redémarrage de Desktop.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildArgs, childEnvFor, parseResult } from './lib.js';

const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function jobDir(jobsDir, jobId) {
  if (!/^[\w-]+$/.test(jobId)) throw new Error(`job_id invalide : ${jobId}`);
  const dir = join(jobsDir, jobId);
  if (!existsSync(join(dir, 'meta.json'))) throw new Error(`Job inconnu : ${jobId}`);
  return dir;
}

function killGroup(pid) {
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} }, 2000).unref();
}

export function startJob({ claudeBin = 'claude', jobsDir, prompt, cwd, sessionId, label, allowedTools, permissionMode, model, configDir, jobTimeoutMs = 0, env = {} }) {
  if (cwd && !existsSync(cwd)) throw new Error(`Dossier introuvable : ${cwd}`);
  const jobId = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
  const dir = join(jobsDir, jobId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'prompt.txt'), prompt);

  // sh redirige les sorties vers des fichiers et note le code de sortie : le serveur peut mourir sans perdre le résultat.
  // sh tourne dans le dossier de travail : les fichiers du job passent par $CDEL_JOB_DIR (chemin absolu).
  const script = 'd="$CDEL_JOB_DIR"; "$0" "$@" < "$d/prompt.txt" > "$d/out.json" 2> "$d/err.txt"; echo $? > "$d/exit_code.tmp" && mv "$d/exit_code.tmp" "$d/exit_code"';
  const child = spawn('/bin/sh', ['-c', script, claudeBin, ...buildArgs({ sessionId, allowedTools, permissionMode, model })], {
    cwd: cwd || undefined,
    env: { ...childEnvFor({ configDir, env }), CDEL_JOB_DIR: dir },
    detached: true, // groupe de processus à part : annulable d'un coup, survit au serveur
    stdio: 'ignore',
  });
  child.unref();

  const meta = {
    jobId, label: label || null, pid: child.pid, cwd: cwd || null, sessionId: sessionId || null,
    configDir: configDir || null, model: model || null, startedAt: new Date().toISOString(), jobTimeoutMs,
    promptPreview: prompt.slice(0, 200),
  };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  return { jobId, status: 'running', ...meta };
}

export function getJob({ jobsDir, jobId }) {
  const dir = jobDir(jobsDir, jobId);
  const meta = readJson(join(dir, 'meta.json'));
  const elapsedS = Math.round((Date.now() - Date.parse(meta.startedAt)) / 1000);
  const base = { jobId, label: meta.label, model: meta.model || null, startedAt: meta.startedAt, elapsedS, cwd: meta.cwd };

  const final = read(join(dir, 'final.json'));
  if (final) return { ...base, ...JSON.parse(final) };

  const code = read(join(dir, 'exit_code'));
  if (code !== null) {
    const exit = Number(code.trim());
    const out = read(join(dir, 'out.json')) || '';
    let res;
    if (exit !== 0) {
      res = { status: 'failed', error: `claude a quitté avec le code ${exit} : ${(read(join(dir, 'err.txt')) || out).slice(0, 1000)}` };
    } else {
      try {
        const r = parseResult(out);
        res = { status: r.isError ? 'failed' : 'done', result: r, ...(r.isError ? { error: r.text } : {}) };
      } catch (e) { res = { status: 'failed', error: e.message }; }
    }
    writeFileSync(join(dir, 'final.json'), JSON.stringify(res));
    return { ...base, ...res };
  }

  if (alive(meta.pid)) {
    if (meta.jobTimeoutMs > 0 && Date.now() - Date.parse(meta.startedAt) > meta.jobTimeoutMs) {
      killGroup(meta.pid);
      const res = { status: 'timeout', error: `Arrêté après ${Math.round(meta.jobTimeoutMs / 1000)} s (CLAUDE_DELEGATE_JOB_TIMEOUT_MS). Reprendre avec son session_id si besoin.` };
      writeFileSync(join(dir, 'final.json'), JSON.stringify(res));
      return { ...base, ...res };
    }
    return { ...base, status: 'running' };
  }
  const res = { status: 'lost', error: 'Le processus a disparu sans écrire de résultat (machine éteinte ou tué).' };
  writeFileSync(join(dir, 'final.json'), JSON.stringify(res));
  return { ...base, ...res };
}

export async function waitJob({ jobsDir, jobId, waitMs = 0, pollMs = 200 }) {
  const end = Date.now() + waitMs;
  for (;;) {
    const j = getJob({ jobsDir, jobId });
    if (j.status !== 'running' || Date.now() >= end) return j;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, end - Date.now()))));
  }
}

export function cancelJob({ jobsDir, jobId }) {
  const j = getJob({ jobsDir, jobId });
  if (j.status !== 'running') return j;
  const dir = jobDir(jobsDir, jobId);
  killGroup(readJson(join(dir, 'meta.json')).pid);
  const res = { status: 'cancelled' };
  writeFileSync(join(dir, 'final.json'), JSON.stringify(res));
  return { ...j, ...res };
}

export function listJobs({ jobsDir, limit = 30 }) {
  if (!existsSync(jobsDir)) return [];
  return readdirSync(jobsDir)
    .filter((d) => existsSync(join(jobsDir, d, 'meta.json')))
    .map((d) => ({ d, t: readJson(join(jobsDir, d, 'meta.json')).startedAt }))
    .sort((a, b) => (a.t < b.t ? 1 : a.t > b.t ? -1 : b.d.localeCompare(a.d)))
    .slice(0, limit)
    .map(({ d }) => getJob({ jobsDir, jobId: d }));
}

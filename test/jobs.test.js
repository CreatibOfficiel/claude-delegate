// Jobs en arrière-plan : la tâche tourne détachée, son résultat est écrit sur disque.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startJob, getJob, waitJob, cancelJob, listJobs } from '../jobs.js';

const FAKE = fileURLToPath(new URL('./fake-claude.js', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'cdel-job-')));
const base = (over = {}) => ({ claudeBin: FAKE, jobsDir: tmp(), cwd: tmp(), allowedTools: ['Read'], jobTimeoutMs: 60_000, ...over });

describe('jobs', () => {
  test('démarre, tourne, puis rend le résultat et le session_id', async () => {
    const o = base({ env: { FAKE_MODE: 'slow', FAKE_DELAY_MS: '600' } });
    const { jobId } = startJob({ ...o, prompt: 'cartographie lot 20' });
    assert.equal(getJob({ jobsDir: o.jobsDir, jobId }).status, 'running');
    const j = await waitJob({ jobsDir: o.jobsDir, jobId, waitMs: 10_000 });
    assert.equal(j.status, 'done');
    assert.equal(j.result.text, 'slow: cartographie lot 20');
    assert.equal(j.result.sessionId, 'sess-slow');
  });

  test('passe le compte (CLAUDE_CONFIG_DIR), le dossier et les outils', async () => {
    const o = base();
    const record = join(o.jobsDir, 'rec.json');
    const { jobId } = startJob({ ...o, prompt: 'x', configDir: '/h/.claude-second', sessionId: 'sess-9', env: { FAKE_RECORD: record } });
    assert.equal((await waitJob({ jobsDir: o.jobsDir, jobId, waitMs: 10_000 })).status, 'done');
    const rec = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(rec.configDir, '/h/.claude-second');
    assert.equal(rec.cwd, o.cwd);
    assert.ok(rec.argv.includes('--resume') && rec.argv.includes('sess-9'));
    assert.ok(rec.argv.includes('Read'));
  });

  test('échec de claude : statut failed avec le message', async () => {
    const o = base({ env: { FAKE_MODE: 'crash' } });
    const { jobId } = startJob({ ...o, prompt: 'x' });
    const j = await waitJob({ jobsDir: o.jobsDir, jobId, waitMs: 10_000 });
    assert.equal(j.status, 'failed');
    assert.match(j.error, /Invalid API key/);
  });

  test('annulation : tue le processus', async () => {
    const o = base({ env: { FAKE_MODE: 'hang' } });
    const { jobId } = startJob({ ...o, prompt: 'x' });
    assert.equal(cancelJob({ jobsDir: o.jobsDir, jobId }).status, 'cancelled');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(getJob({ jobsDir: o.jobsDir, jobId }).status, 'cancelled');
  });

  test('durée max dépassée : le job est arrêté et marqué timeout', async () => {
    const o = base({ jobTimeoutMs: 300, env: { FAKE_MODE: 'hang' } });
    const { jobId } = startJob({ ...o, prompt: 'x' });
    const j = await waitJob({ jobsDir: o.jobsDir, jobId, waitMs: 5_000 });
    assert.equal(j.status, 'timeout');
  });

  test('waitJob rend la main si le job tourne encore', async () => {
    const o = base({ env: { FAKE_MODE: 'hang' } });
    const { jobId } = startJob({ ...o, prompt: 'x' });
    const t0 = Date.now();
    assert.equal((await waitJob({ jobsDir: o.jobsDir, jobId, waitMs: 400 })).status, 'running');
    assert.ok(Date.now() - t0 < 3000);
    cancelJob({ jobsDir: o.jobsDir, jobId });
  });

  test('liste les jobs, du plus récent au plus ancien, avec un libellé', async () => {
    const o = base();
    const a = startJob({ ...o, prompt: 'premier', label: 'UK 20' });
    await new Promise((r) => setTimeout(r, 20));
    const b = startJob({ ...o, prompt: 'second', label: 'DACH 13' });
    const l = listJobs({ jobsDir: o.jobsDir });
    assert.deepEqual(l.map((j) => j.jobId), [b.jobId, a.jobId]);
    assert.equal(l[0].label, 'DACH 13');
  });

  test('job inconnu : erreur claire', () => {
    assert.throws(() => getJob({ jobsDir: tmp(), jobId: 'nope' }), /inconnu/);
  });

  test('dossier de travail inexistant : refusé au démarrage', () => {
    assert.throws(() => startJob({ ...base(), cwd: '/nope/nope', prompt: 'x' }), /\/nope\/nope/);
  });
});

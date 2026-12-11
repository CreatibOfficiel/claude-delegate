import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import { buildArgs, parseResult, runClaude, loadConfig, accountStatus, resolveCallEnv, mergeTools, commandFor } from '../lib.js';

const FAKE = fileURLToPath(new URL('./fake-claude.js', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'cdel-')));

describe('buildArgs', () => {
  test('mode print + sortie JSON, le prompt ne passe pas en argument', () => {
    const args = buildArgs({});
    assert.deepEqual(args.slice(0, 3), ['-p', '--output-format', 'json']);
  });

  test('reprend une session existante', () => {
    const args = buildArgs({ sessionId: 'abc' });
    assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'abc']);
  });

  test('outils autorisés, mode de permission et modèle', () => {
    const args = buildArgs({ allowedTools: ['Read', 'Grep'], permissionMode: 'acceptEdits', model: 'sonnet' });
    assert.ok(args.join(' ').includes('--allowedTools Read,Grep'));
    assert.ok(args.join(' ').includes('--permission-mode acceptEdits'));
    assert.ok(args.join(' ').includes('--model sonnet'));
  });

  test("n'ajoute rien de vide", () => {
    const args = buildArgs({ allowedTools: [], permissionMode: '', model: '' });
    assert.ok(!args.includes('--allowedTools'));
    assert.ok(!args.includes('--permission-mode'));
    assert.ok(!args.includes('--model'));
    assert.ok(!args.includes('--resume'));
  });
});

describe('parseResult', () => {
  test('succès', () => {
    const r = parseResult(JSON.stringify({ is_error: false, result: 'ok', session_id: 's1', total_cost_usd: 0.2 }));
    assert.deepEqual(r, { text: 'ok', sessionId: 's1', isError: false, costUsd: 0.2 });
  });

  test('erreur signalée par Claude', () => {
    const r = parseResult(JSON.stringify({ is_error: true, subtype: 'error_max_turns', session_id: 's2' }));
    assert.equal(r.isError, true);
    assert.match(r.text, /error_max_turns/);
  });

  test('sortie non JSON : erreur explicite avec un extrait', () => {
    assert.throws(() => parseResult('boom'), /JSON.*boom/s);
  });
});

describe('runClaude (faux binaire)', () => {
  test('envoie le prompt sur stdin, dans le bon dossier, avec le token', async () => {
    const dir = tmp();
    const record = join(dir, 'rec.json');
    const r = await runClaude({
      claudeBin: FAKE, prompt: '--pas une option', cwd: dir,
      env: { FAKE_RECORD: record, CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
    });
    assert.deepEqual(r, { text: 'echo: --pas une option', sessionId: 'sess-123', isError: false, costUsd: 0.01 });
    const rec = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(rec.stdin, '--pas une option');
    assert.equal(rec.cwd, dir);
    assert.equal(rec.token, 'tok');
    assert.equal(rec.argv[0], '-p');
  });

  test('configDir : lance claude sur l’autre compte (CLAUDE_CONFIG_DIR)', async () => {
    const dir = tmp();
    const record = join(dir, 'rec.json');
    await runClaude({ claudeBin: FAKE, prompt: 'x', cwd: dir, configDir: '/h/.claude-second', env: { FAKE_RECORD: record } });
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).configDir, '/h/.claude-second');
  });

  test('code de sortie non nul : rejette avec stderr', async () => {
    await assert.rejects(
      runClaude({ claudeBin: FAKE, prompt: 'x', env: { FAKE_MODE: 'crash' } }),
      /code 1.*Invalid API key/s,
    );
  });

  test('sortie illisible : rejette', async () => {
    await assert.rejects(runClaude({ claudeBin: FAKE, prompt: 'x', env: { FAKE_MODE: 'garbage' } }), /JSON/);
  });

  test('timeout : tue le processus et rejette', async () => {
    const t0 = Date.now();
    await assert.rejects(
      runClaude({ claudeBin: FAKE, prompt: 'x', timeoutMs: 300, env: { FAKE_MODE: 'hang' } }),
      /timeout/i,
    );
    assert.ok(Date.now() - t0 < 5000);
  });

  test('dossier inexistant : rejette clairement', async () => {
    await assert.rejects(runClaude({ claudeBin: FAKE, prompt: 'x', cwd: '/nope/nope' }), /\/nope\/nope/);
  });
});

describe('loadConfig', () => {
  test('valeurs par défaut prudentes (lecture seule)', () => {
    const c = loadConfig({ HOME: '/Users/x' });
    assert.equal(c.claudeBin, 'claude');
    assert.equal(c.defaultCwd, '/Users/x');
    assert.deepEqual(c.allowedTools, ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']);
    assert.equal(c.permissionMode, '');
    assert.equal(c.model, 'sonnet');
    assert.equal(c.timeoutMs, 600_000);
  });

  test('surchargeable par variables d’environnement', () => {
    const c = loadConfig({
      HOME: '/h', CLAUDE_BIN: '/bin/c', CLAUDE_DELEGATE_CWD: '/w',
      CLAUDE_DELEGATE_ALLOWED_TOOLS: 'Read, Edit ,Bash(git *)', CLAUDE_DELEGATE_PERMISSION_MODE: 'acceptEdits',
      CLAUDE_DELEGATE_MODEL: 'opus', CLAUDE_DELEGATE_TIMEOUT_MS: '1000',
    });
    assert.deepEqual(
      { claudeBin: c.claudeBin, defaultCwd: c.defaultCwd, allowedTools: c.allowedTools, permissionMode: c.permissionMode, model: c.model, timeoutMs: c.timeoutMs },
      { claudeBin: '/bin/c', defaultCwd: '/w', allowedTools: ['Read', 'Edit', 'Bash(git *)'], permissionMode: 'acceptEdits', model: 'opus', timeoutMs: 1000 },
    );
  });

  test('compte, dossier des jobs et durée max des jobs', () => {
    const d = loadConfig({ HOME: '/h' });
    assert.equal(d.configDir, '');
    assert.equal(d.jobsDir, join('/h', '.claude-delegate', 'jobs'));
    assert.equal(d.jobTimeoutMs, 3 * 3600_000);
    const c = loadConfig({ HOME: '/h', CLAUDE_DELEGATE_CONFIG_DIR: '/h/.claude-second', CLAUDE_DELEGATE_JOBS_DIR: '/j', CLAUDE_DELEGATE_JOB_TIMEOUT_MS: '5000' });
    assert.equal(c.configDir, '/h/.claude-second');
    assert.equal(c.jobsDir, '/j');
    assert.equal(c.jobTimeoutMs, 5000);
  });
});

describe('loadConfig sous Windows', () => {
  test('sans HOME : USERPROFILE sert de dossier personnel', () => {
    const c = loadConfig({ USERPROFILE: 'C:\\Users\\x' });
    assert.equal(c.defaultCwd, 'C:\\Users\\x');
    assert.equal(c.jobsDir, join('C:\\Users\\x', '.claude-delegate', 'jobs'));
  });
});

describe('resolveCallEnv (variables par appel)', () => {
  test('lit le jeton dans le fichier, sans les blancs de fin', () => {
    const f = join(tmp(), 'token');
    writeFileSync(f, 'pat-123\r\n');
    assert.deepEqual(resolveCallEnv({ envFiles: { HUBSPOT_TOKEN: f } }), { HUBSPOT_TOKEN: 'pat-123' });
  });

  test('variables simples et fichiers ensemble', () => {
    const f = join(tmp(), 'token');
    writeFileSync(f, 'secret');
    assert.deepEqual(resolveCallEnv({ env: { PORTAL: 'edflex' }, envFiles: { TOKEN: f } }), { PORTAL: 'edflex', TOKEN: 'secret' });
  });

  test('rien demandé : rien ajouté', () => {
    assert.deepEqual(resolveCallEnv(), {});
    assert.deepEqual(resolveCallEnv({ env: undefined, envFiles: undefined }), {});
  });

  test('fichier absent : erreur qui nomme la variable et le chemin', () => {
    assert.throws(() => resolveCallEnv({ envFiles: { TOKEN: '/nope/token' } }), /TOKEN.*\/nope\/token/);
  });

  test('refuse les variables qui changent le compte ou le binaire', () => {
    for (const name of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'PATH', 'Path', 'NODE_OPTIONS', 'HOME']) {
      assert.throws(() => resolveCallEnv({ env: { [name]: 'x' } }), /réservée/, name);
    }
  });

  test('refuse un nom de variable invalide', () => {
    assert.throws(() => resolveCallEnv({ env: { 'A=B': 'x' } }), /invalide/);
  });
});

describe('mergeTools (outils par appel)', () => {
  test('ajoute aux outils du serveur, sans doublon', () => {
    assert.deepEqual(mergeTools(['Read', 'Bash(git *)'], ['Bash(curl *)', 'Read', ' ']), ['Read', 'Bash(git *)', 'Bash(curl *)']);
  });

  test('sans ajout : les outils du serveur', () => {
    assert.deepEqual(mergeTools(['Read'], undefined), ['Read']);
  });
});

describe('commandFor', () => {
  test('un script .js se lance avec node', () => {
    assert.deepEqual(commandFor('/x/claude.js', ['-p']), [process.execPath, ['/x/claude.js', '-p']]);
  });

  test('un binaire se lance tel quel', () => {
    assert.deepEqual(commandFor('claude', ['-p']), ['claude', ['-p']]);
  });
});

describe('runClaude, variables par appel', () => {
  test('la seconde session reçoit la variable', async () => {
    const dir = tmp();
    const record = join(dir, 'rec.json');
    await runClaude({ claudeBin: FAKE, prompt: 'x', cwd: dir, env: { FAKE_RECORD: record, FAKE_PROBE: 'HUBSPOT_TOKEN', HUBSPOT_TOKEN: 'pat-9' } });
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).probe, 'pat-9');
  });
});

describe('accountStatus', () => {
  test('lit le compte du dossier de config visé', async () => {
    const a = await accountStatus({ claudeBin: FAKE, configDir: '/h/.claude-second', env: { FAKE_EMAIL: 'b@x.fr' } });
    assert.equal(a.email, 'b@x.fr');
    assert.equal(a.loggedIn, true);
    assert.equal(a.configDirectory, '/h/.claude-second');
  });
});

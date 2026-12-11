// Test de bout en bout : un vrai client MCP parle au serveur sur stdio, avec le faux claude.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-claude.js', import.meta.url));

async function connect(extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_BIN: FAKE, ...extraEnv },
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  return client;
}

describe('serveur MCP', () => {
  let client;
  before(async () => { client = await connect(); });
  after(async () => { await client.close(); });

  test('expose ask_claude_code', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'ask_claude_code');
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema.required, ['prompt']);
    assert.ok('cwd' in tool.inputSchema.properties);
    assert.ok('session_id' in tool.inputSchema.properties);
  });

  test('renvoie la réponse et le session_id', async () => {
    const res = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'salut' } });
    assert.ok(!res.isError);
    const text = res.content.map((c) => c.text).join('\n');
    assert.match(text, /echo: salut/);
    assert.match(text, /sess-123/);
  });

  test('une panne de claude devient une erreur d’outil, pas un crash', async () => {
    const res = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x', cwd: '/nope/nope' } });
    assert.equal(res.isError, true);
    // le serveur répond encore ensuite
    const ok = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'encore' } });
    assert.ok(!ok.isError);
  });
});

describe('serveur MCP, claude en erreur', () => {
  test('is_error de claude remonte en isError', async () => {
    const client = await connect({ FAKE_MODE: 'is_error' });
    try {
      const res = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x' } });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /too many turns|error_max_turns/);
    } finally { await client.close(); }
  });
});

describe('serveur MCP, jobs et compte', () => {
  test('expose les outils de job et de compte', async () => {
    const client = await connect();
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(names, ['ask_claude_code', 'cancel_claude_code_job', 'claude_code_account', 'get_claude_code_job', 'list_claude_code_jobs', 'start_claude_code_job']);
    } finally { await client.close(); }
  });

  test('start puis get : le résultat arrive sans timeout de 10 minutes', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const jobs = mkdtempSync(join(tmpdir(), 'cdel-srv-'));
    const client = await connect({ CLAUDE_DELEGATE_JOBS_DIR: jobs, FAKE_MODE: 'slow', FAKE_DELAY_MS: '500' });
    try {
      const s = await client.callTool({ name: 'start_claude_code_job', arguments: { prompt: 'lot 21', label: 'UK 21' } });
      assert.ok(!s.isError);
      const jobId = s.content[0].text.match(/job_id: (\S+)/)[1];
      const g = await client.callTool({ name: 'get_claude_code_job', arguments: { job_id: jobId, wait_seconds: 10 } });
      assert.ok(!g.isError);
      assert.match(g.content[0].text, /done/);
      assert.match(g.content[0].text, /slow: lot 21/);
      assert.match(g.content[0].text, /sess-slow/);
      const l = await client.callTool({ name: 'list_claude_code_jobs', arguments: {} });
      assert.match(l.content[0].text, /UK 21/);
    } finally { await client.close(); }
  });

  test('claude_code_account dit quel compte est utilisé', async () => {
    const client = await connect({ CLAUDE_DELEGATE_CONFIG_DIR: '/h/.claude-second', FAKE_EMAIL: 'b@x.fr' });
    try {
      const r = await client.callTool({ name: 'claude_code_account', arguments: {} });
      assert.match(r.content[0].text, /b@x\.fr/);
      assert.match(r.content[0].text, /\.claude-second/);
    } finally { await client.close(); }
  });
});

describe('serveur MCP, choix du modèle', () => {
  const tmp = async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const d = mkdtempSync(join(tmpdir(), 'cdel-model-'));
    return { d, rec: join(d, 'rec.json'), jobs: join(d, 'jobs') };
  };
  const argvOf = async (rec) => JSON.parse((await import('node:fs')).readFileSync(rec, 'utf8')).argv.join(' ');

  test('les deux outils exposent un paramètre model', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      for (const n of ['ask_claude_code', 'start_claude_code_job']) {
        assert.ok('model' in tools.find((t) => t.name === n).inputSchema.properties, n);
      }
    } finally { await client.close(); }
  });

  test('sans model : sonnet par défaut, pas le modèle du terminal', async () => {
    const { rec } = await tmp();
    const client = await connect({ FAKE_RECORD: rec });
    try {
      await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x' } });
      assert.match(await argvOf(rec), /--model sonnet/);
    } finally { await client.close(); }
  });

  test('model passé à ask_claude_code remplace le défaut', async () => {
    const { rec } = await tmp();
    const client = await connect({ FAKE_RECORD: rec });
    try {
      await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x', model: 'haiku' } });
      const a = await argvOf(rec);
      assert.match(a, /--model haiku/);
      assert.doesNotMatch(a, /sonnet/);
    } finally { await client.close(); }
  });

  test('model passé à start_claude_code_job est utilisé et affiché', async () => {
    const { rec, jobs } = await tmp();
    const client = await connect({ FAKE_RECORD: rec, CLAUDE_DELEGATE_JOBS_DIR: jobs });
    try {
      const s = await client.callTool({ name: 'start_claude_code_job', arguments: { prompt: 'lot', model: 'opus' } });
      assert.match(s.content[0].text, /modèle: opus/);
      const jobId = s.content[0].text.match(/job_id: (\S+)/)[1];
      const g = await client.callTool({ name: 'get_claude_code_job', arguments: { job_id: jobId, wait_seconds: 10 } });
      assert.match(g.content[0].text, /modèle: opus/);
      assert.match(await argvOf(rec), /--model opus/);
    } finally { await client.close(); }
  });

  test('CLAUDE_DELEGATE_MODEL change le défaut', async () => {
    const { rec } = await tmp();
    const client = await connect({ FAKE_RECORD: rec, CLAUDE_DELEGATE_MODEL: 'haiku' });
    try {
      await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x' } });
      assert.match(await argvOf(rec), /--model haiku/);
    } finally { await client.close(); }
  });
});

describe('serveur MCP, jetons et outils par appel', () => {
  const tmp = async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const d = mkdtempSync(join(tmpdir(), 'cdel-call-'));
    const token = join(d, 'token');
    writeFileSync(token, 'pat-secret\n');
    return { d, token, rec: join(d, 'rec.json'), jobs: join(d, 'jobs') };
  };
  const recOf = async (rec) => JSON.parse((await import('node:fs')).readFileSync(rec, 'utf8'));

  test('les deux outils exposent env_files, env et extra_allowed_tools', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      for (const n of ['ask_claude_code', 'start_claude_code_job']) {
        const props = tools.find((t) => t.name === n).inputSchema.properties;
        for (const p of ['env_files', 'env', 'extra_allowed_tools']) assert.ok(p in props, `${n}.${p}`);
      }
    } finally { await client.close(); }
  });

  test('ask_claude_code : le jeton du fichier arrive, sans apparaître dans la réponse', async () => {
    const { token, rec } = await tmp();
    const client = await connect({ FAKE_RECORD: rec, FAKE_PROBE: 'HUBSPOT_TOKEN' });
    try {
      const r = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x', env_files: { HUBSPOT_TOKEN: token } } });
      assert.ok(!r.isError, r.content[0].text);
      assert.doesNotMatch(r.content[0].text, /pat-secret/);
      assert.equal((await recOf(rec)).probe, 'pat-secret');
    } finally { await client.close(); }
  });

  test('ask_claude_code : outils en plus de ceux du serveur, pour cet appel seulement', async () => {
    const { rec } = await tmp();
    const client = await connect({ FAKE_RECORD: rec, CLAUDE_DELEGATE_ALLOWED_TOOLS: 'Read,Bash(git *)' });
    try {
      await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x', extra_allowed_tools: ['Bash(curl *)'] } });
      const argv = (await recOf(rec)).argv;
      assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'Read,Bash(git *),Bash(curl *)');
      await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'y' } });
      const next = (await recOf(rec)).argv;
      assert.equal(next[next.indexOf('--allowedTools') + 1], 'Read,Bash(git *)');
    } finally { await client.close(); }
  });

  test('start_claude_code_job : jeton et outils passent aussi au job', async () => {
    const { token, rec, jobs } = await tmp();
    const client = await connect({ FAKE_RECORD: rec, FAKE_PROBE: 'HUBSPOT_TOKEN', CLAUDE_DELEGATE_JOBS_DIR: jobs });
    try {
      const s = await client.callTool({ name: 'start_claude_code_job', arguments: {
        prompt: 'x', env_files: { HUBSPOT_TOKEN: token }, extra_allowed_tools: ['Bash(node *)'],
      } });
      assert.ok(!s.isError, s.content[0].text);
      const jobId = s.content[0].text.match(/job_id: (\S+)/)[1];
      const g = await client.callTool({ name: 'get_claude_code_job', arguments: { job_id: jobId, wait_seconds: 10 } });
      assert.match(g.content[0].text, /done/);
      const r = await recOf(rec);
      assert.equal(r.probe, 'pat-secret');
      assert.ok(r.argv.join(' ').includes('Bash(node *)'));
      // le secret n'est pas écrit dans les fichiers du job
      const { readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      assert.doesNotMatch(readFileSync(join(jobs, jobId, 'meta.json'), 'utf8'), /pat-secret/);
    } finally { await client.close(); }
  });

  test('variable réservée ou fichier absent : erreur d’outil, claude pas lancé', async () => {
    const { rec } = await tmp();
    const client = await connect({ FAKE_RECORD: rec });
    try {
      const a = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x', env: { CLAUDE_CONFIG_DIR: '/autre' } } });
      assert.equal(a.isError, true);
      assert.match(a.content[0].text, /réservée/);
      const b = await client.callTool({ name: 'ask_claude_code', arguments: { prompt: 'x', env_files: { TOKEN: '/nope/token' } } });
      assert.equal(b.isError, true);
      assert.match(b.content[0].text, /introuvable/);
      const { existsSync } = await import('node:fs');
      assert.equal(existsSync(rec), false);
    } finally { await client.close(); }
  });
});

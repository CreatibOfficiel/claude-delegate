#!/usr/bin/env node
// Faux binaire `claude` pour les tests : enregistre l'appel dans FAKE_RECORD, répond selon FAKE_MODE.
import { writeFileSync } from 'node:fs';

if (process.argv[2] === 'auth') {
  process.stdout.write(JSON.stringify({
    loggedIn: true, email: process.env.FAKE_EMAIL ?? 'second@example.com',
    subscriptionType: 'max', configDirectory: process.env.CLAUDE_CONFIG_DIR ?? null,
  }));
  process.exit(0);
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  if (process.env.FAKE_RECORD) {
    writeFileSync(process.env.FAKE_RECORD, JSON.stringify({
      argv: process.argv.slice(2),
      stdin,
      cwd: process.cwd(),
      token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
      configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
      // FAKE_PROBE=NOM : enregistre la valeur de la variable NOM (vérifie qu'une variable par appel arrive bien).
      probe: process.env.FAKE_PROBE ? (process.env[process.env.FAKE_PROBE] ?? null) : null,
    }));
  }
  const mode = process.env.FAKE_MODE ?? 'success';
  if (mode === 'slow') {
    setTimeout(() => process.stdout.write(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false,
      result: `slow: ${stdin.trim()}`, session_id: 'sess-slow', total_cost_usd: 0.02,
    })), Number(process.env.FAKE_DELAY_MS ?? 800));
  } else if (mode === 'success') {
    process.stdout.write(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false,
      result: `echo: ${stdin.trim()}`, session_id: 'sess-123', total_cost_usd: 0.01,
    }));
  } else if (mode === 'is_error') {
    process.stdout.write(JSON.stringify({
      type: 'result', subtype: 'error_max_turns', is_error: true,
      result: 'too many turns', session_id: 'sess-err',
    }));
  } else if (mode === 'crash') {
    process.stderr.write('Invalid API key');
    process.exit(1);
  } else if (mode === 'garbage') {
    process.stdout.write('not json at all');
  } else if (mode === 'hang') {
    setTimeout(() => {}, 60_000);
  }
});

#!/usr/bin/env node
// Lanceur d'un job, détaché du serveur MCP (remplace /bin/sh, pour marcher aussi sous Windows).
// Usage : node job-runner.js <dossier du job> <commande> [arguments...]
// Envoie prompt.txt sur stdin, écrit out.json et err.txt, puis exit_code une fois fini (écriture atomique) :
// le serveur peut mourir ou redémarrer sans perdre le résultat.
import { spawn } from 'node:child_process';
import { appendFileSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, cmd, ...args] = process.argv.slice(2);
const errFile = join(dir, 'err.txt');

const child = spawn(cmd, args, {
  stdio: [openSync(join(dir, 'prompt.txt'), 'r'), openSync(join(dir, 'out.json'), 'w'), openSync(errFile, 'w')],
  windowsHide: true,
});

let done = false;
function finish(code) {
  if (done) return;
  done = true;
  writeFileSync(join(dir, 'exit_code.tmp'), `${code}\n`);
  renameSync(join(dir, 'exit_code.tmp'), join(dir, 'exit_code'));
}

child.on('error', (e) => { appendFileSync(errFile, `Impossible de lancer ${cmd} : ${e.message}\n`); finish(127); });
child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));

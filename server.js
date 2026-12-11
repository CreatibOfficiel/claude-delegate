#!/usr/bin/env node
// Serveur MCP : une session Claude délègue une tâche à une seconde session Claude Code,
// sur un autre compte (CLAUDE_DELEGATE_CONFIG_DIR), en direct ou en job d'arrière-plan.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig, runClaude, accountStatus, resolveCallEnv, mergeTools } from './lib.js';
import { startJob, waitJob, cancelJob, listJobs } from './jobs.js';

const config = loadConfig();
const server = new McpServer({ name: 'claude-delegate', version: '0.3.0' });

const run = (common) => ({
  claudeBin: config.claudeBin,
  allowedTools: config.allowedTools,
  permissionMode: config.permissionMode,
  model: config.model,
  configDir: config.configDir,
  ...common,
});
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
const safe = (fn) => async (args) => { try { return await fn(args); } catch (err) { return text(err.message, true); } };

const promptSchema = z.string().min(1).describe('La demande complète, autonome (la seconde session ne voit pas cette conversation).');
const cwdSchema = z.string().optional().describe(`Dossier de travail absolu. Par défaut : ${config.defaultCwd}`);
const modelSchema = z.string().optional().describe(`Modèle de la seconde session (sonnet, haiku, opus ou identifiant complet). Par défaut : ${config.model || 'celui du terminal'}. Préférer sonnet ou haiku pour les lots : opus vide vite le forfait.`);
const sessionSchema = z.string().optional().describe("session_id d'un appel ou d'un job précédent, pour reprendre la même conversation là où elle s'est arrêtée.");
const envFilesSchema = z.record(z.string(), z.string()).optional().describe(
  'Jetons et secrets pour cet appel : { NOM_VARIABLE: "chemin absolu du fichier" }. Le serveur lit le fichier et donne son contenu ' +
  'à la seconde session dans la variable NOM_VARIABLE (ex. { "HUBSPOT_TOKEN": "C:\\\\Users\\\\moi\\\\.hubspot-token" }). ' +
  "À préférer à env pour tout secret : la valeur n'apparaît jamais dans la conversation. Dire à la seconde session d'utiliser $NOM_VARIABLE.",
);
const envSchema = z.record(z.string(), z.string()).optional().describe(
  'Variables d’environnement non secrètes pour cet appel : { NOM: "valeur" }. Pour un jeton, utiliser env_files. ' +
  'Les variables CLAUDE_*, ANTHROPIC_*, PATH, HOME, etc. sont refusées.',
);
const extraToolsSchema = z.array(z.string()).optional().describe(
  `Outils à autoriser en plus pour cet appel seulement, au format Claude Code (ex. ["Bash(curl *)", "Bash(node *)"]). ` +
  `Toujours autorisés : ${config.allowedTools.join(', ') || 'aucun'}. N'ajouter que ce dont la tâche a besoin.`,
);
const callSchemas = { env_files: envFilesSchema, env: envSchema, extra_allowed_tools: extraToolsSchema };

// Réglages propres à un appel : variables (fichiers lus ici) et outils en plus de ceux du serveur.
const callOptions = ({ env, env_files, extra_allowed_tools }) => ({
  env: resolveCallEnv({ env, envFiles: env_files }),
  allowedTools: mergeTools(config.allowedTools, extra_allowed_tools),
});

function formatJob(j) {
  const lines = [`job_id: ${j.jobId}`, `statut: ${j.status}`, `démarré: ${j.startedAt} (${j.elapsedS} s)`];
  if (j.label) lines.splice(1, 0, `libellé: ${j.label}`);
  if (j.model) lines.push(`modèle: ${j.model}`);
  if (j.cwd) lines.push(`dossier: ${j.cwd}`);
  if (j.error) lines.push(`erreur: ${j.error}`);
  if (j.result) {
    if (j.result.sessionId) lines.push(`session_id: ${j.result.sessionId}`);
    if (j.result.costUsd != null) lines.push(`coût: ${j.result.costUsd} $`);
    lines.push('', j.result.text);
  }
  return lines.join('\n');
}

server.registerTool(
  'ask_claude_code',
  {
    title: 'Demander à Claude Code (seconde session, réponse directe)',
    description:
      "Délègue une tâche courte (moins de 10 minutes) à une seconde session Claude Code sur ce Mac, sur un autre compte Claude, " +
      "avec accès aux fichiers locaux. Attend sa réponse finale. Pour une tâche longue, utiliser start_claude_code_job.",
    inputSchema: { prompt: promptSchema, cwd: cwdSchema, session_id: sessionSchema, model: modelSchema, ...callSchemas },
  },
  safe(async ({ prompt, cwd, session_id, model, ...call }) => {
    const r = await runClaude(run({
      ...(model ? { model } : {}), ...callOptions(call),
      prompt, cwd: cwd || config.defaultCwd, sessionId: session_id, timeoutMs: config.timeoutMs,
    }));
    const footer = r.sessionId ? `\n\n[session_id: ${r.sessionId}]` : '';
    return text(`${r.text}${footer}`, r.isError);
  }),
);

server.registerTool(
  'start_claude_code_job',
  {
    title: 'Lancer un job Claude Code en arrière-plan',
    description:
      "Lance une tâche longue dans une seconde session Claude Code (autre compte), détachée : rend tout de suite un job_id. " +
      "Pas de limite de 10 minutes ; plusieurs jobs peuvent tourner en parallèle. Suivre avec get_claude_code_job.",
    inputSchema: {
      prompt: promptSchema, cwd: cwdSchema, session_id: sessionSchema, model: modelSchema,
      label: z.string().optional().describe('Libellé court pour retrouver le job (ex. « UK lot 20 »).'),
      ...callSchemas,
    },
  },
  safe(async ({ prompt, cwd, session_id, label, model, ...call }) => {
    const j = startJob(run({
      ...(model ? { model } : {}), ...callOptions(call),
      jobsDir: config.jobsDir, prompt, cwd: cwd || config.defaultCwd, sessionId: session_id, label, jobTimeoutMs: config.jobTimeoutMs,
    }));
    return text(`job_id: ${j.jobId}\nstatut: running${label ? `\nlibellé: ${label}` : ''}${j.model ? `\nmodèle: ${j.model}` : ''}\nSuivre avec get_claude_code_job (wait_seconds pour attendre).`);
  }),
);

server.registerTool(
  'get_claude_code_job',
  {
    title: "État et résultat d'un job",
    description: "Statut d'un job (running, done, failed, cancelled, timeout, lost) et, une fois fini, sa réponse et son session_id. wait_seconds attend la fin jusqu'à ce délai.",
    inputSchema: {
      job_id: z.string().min(1),
      wait_seconds: z.number().min(0).max(240).optional().describe('Attendre la fin du job jusqu’à ce nombre de secondes (max 240). Défaut 0.'),
    },
  },
  safe(async ({ job_id, wait_seconds = 0 }) => {
    const j = await waitJob({ jobsDir: config.jobsDir, jobId: job_id, waitMs: wait_seconds * 1000 });
    return text(formatJob(j), ['failed', 'timeout', 'lost'].includes(j.status));
  }),
);

server.registerTool(
  'cancel_claude_code_job',
  { title: 'Annuler un job', description: 'Arrête un job en cours.', inputSchema: { job_id: z.string().min(1) } },
  safe(async ({ job_id }) => text(formatJob(cancelJob({ jobsDir: config.jobsDir, jobId: job_id })))),
);

server.registerTool(
  'list_claude_code_jobs',
  { title: 'Lister les jobs', description: 'Les 30 derniers jobs, du plus récent au plus ancien, avec leur statut.', inputSchema: {} },
  safe(async () => {
    const jobs = listJobs({ jobsDir: config.jobsDir });
    if (!jobs.length) return text('Aucun job.');
    return text(jobs.map((j) => `${j.jobId}  ${j.status.padEnd(9)} ${j.elapsedS} s  ${j.label || ''}`).join('\n'));
  }),
);

server.registerTool(
  'claude_code_account',
  {
    title: 'Compte utilisé par la seconde session',
    description: 'Dit sur quel compte Claude tourne la seconde session (e-mail, offre, dossier de config), pour vérifier que ce n’est pas celui de la session appelante.',
    inputSchema: {},
  },
  safe(async () => {
    const a = await accountStatus({ claudeBin: config.claudeBin, configDir: config.configDir });
    return text([
      `connecté: ${a.loggedIn ? 'oui' : 'non'}`,
      `compte: ${a.email ?? '?'}`,
      `offre: ${a.subscriptionType ?? '?'}${a.planTier ? ` (${a.planTier})` : ''}`,
      `dossier de config: ${a.configDirectory ?? (config.configDir || '~/.claude')}`,
      `outils autorisés: ${config.allowedTools.join(', ')}`,
    ].join('\n'), !a.loggedIn);
  }),
);

await server.connect(new StdioServerTransport());

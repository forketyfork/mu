import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { modelError } from './adapters.mjs';

const run = promisify(execFile);

export function parseModels(adapter, output) {
  if (adapter === 'codex') {
    const { models } = JSON.parse(output);
    return models.filter((entry) => entry.visibility === 'list').map((entry) => entry.slug);
  }
  if (adapter !== 'pi') throw new Error('Unsupported analysis harness');
  const [header, ...rows] = output.trim().split(/\r?\n/);
  if (header.startsWith('No models available.')) return [];
  if (!/^provider\s+model\b/i.test(header)) throw new Error('Unrecognized pi model table');
  return rows.map((row) => {
    const [provider, model] = row.trim().split(/\s+/);
    if (!provider || !model) throw new Error('Incomplete pi model row');
    return provider + '/' + model;
  });
}

// Catalog queries have no PR input. Run pi outside any project, with the
// same empty settings as a new worker and without loading extensions.
export async function listModels(adapter) {
  const options = { timeout: 12000, maxBuffer: 8 * 1024 * 1024 };
  if (adapter === 'codex') {
    const { stdout } = await run('codex', ['debug', 'models'], options);
    return parseModels(adapter, stdout);
  }
  if (adapter !== 'pi') throw new Error('Unsupported analysis harness');
  const cwd = await mkdtemp(join(tmpdir(), 'mu-catalog-'));
  try {
    const { stdout } = await run(
      'pi',
      ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--list-models'],
      {
        ...options,
        cwd,
        env: { ...process.env, NO_COLOR: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_CODING_AGENT_DIR: cwd },
      },
    );
    return parseModels(adapter, stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function modelChoices(adapter, args, agents, catalog) {
  const choices = new Set();
  function add(model) {
    if (!modelError(adapter, model)) choices.add(model);
  }
  for (const [i, arg] of args.entries()) {
    if (arg === '--model' || (adapter === 'codex' && arg === '-m')) add(args[i + 1]);
    else if (arg.startsWith('--model=')) add(arg.slice('--model='.length));
    else if (adapter === 'codex' && (arg === '-c' || arg === '--config'))
      add(/^model\s*=\s*["']?([^"']+)["']?$/.exec(args[i + 1])?.[1]);
  }
  for (const agent of agents) {
    if (agent.adapter === adapter) add(agent.model);
    for (const usage of Object.values(agent.usage ?? {})) {
      // pi's usage events may omit the provider required by --model.
      if (usage.adapter === adapter && (adapter !== 'pi' || usage.model?.includes('/'))) add(usage.model);
    }
  }
  if (adapter === 'claude') return { models: [...choices] };
  try {
    for (const model of await catalog(adapter)) add(model);
  } catch (error) {
    const command = adapter === 'codex' ? 'codex debug models' : 'pi --list-models';
    const reason = error.killed ? 'timed out' : error.code === 'ENOENT' ? 'was not found' : 'failed';
    return {
      models: [...choices],
      warning: command + ' ' + reason + '. Check the CLI on the Mu host. Only models known to Mu are listed.',
    };
  }
  return { models: [...choices] };
}

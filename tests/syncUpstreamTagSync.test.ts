import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const workflowPath = new URL('../.github/workflows/sync-upstream.yml', import.meta.url);

function git(cwd: string, args: string[], allowFailure = false) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function extractRunScript(stepName: string) {
  const workflow = readFileSync(workflowPath, 'utf8');
  const step = workflow.indexOf(`      - name: ${stepName}\n`);
  if (step < 0) throw new Error(`${stepName} step not found`);
  const runMarker = '        run: |\n';
  const run = workflow.indexOf(runMarker, step);
  if (run < 0) throw new Error(`${stepName} run block not found`);
  const start = run + runMarker.length;
  const next = workflow.indexOf('\n      - name:', start);
  return (
    workflow
      .slice(start, next)
      .split('\n')
      .map((line) => line.replace(/^ {10}/, ''))
      .join('\n') + '\n'
  );
}

function runStep(cwd: string, script: string) {
  const outputPath = join(cwd, '.github-output');
  writeFileSync(outputPath, '');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: outputPath },
  });
  if (result.status !== 0) {
    throw new Error(`step failed: ${result.stderr || result.stdout}`);
  }
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(outputPath, 'utf8').split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) outputs[line.slice(0, index)] = line.slice(index + 1);
  }
  return outputs;
}

test('sync-upstream pushes a tag added upstream after the main sync, without a new main commit', () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-upstream-tag-'));
  try {
    const origin = join(root, 'origin.git');
    const upstream = join(root, 'upstream.git');
    const work = join(root, 'work');
    git(root, ['init', '-q', '--bare', origin]);
    git(root, ['init', '-q', '--bare', upstream]);
    git(root, ['init', '-q', '-b', 'main', work]);
    git(work, ['config', 'user.name', 'test']);
    git(work, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(work, 'a.txt'), 'base\n');
    git(work, ['add', 'a.txt']);
    git(work, ['commit', '-qm', 'M1']);
    const m1 = git(work, ['rev-parse', 'HEAD']).stdout.trim();
    git(work, ['remote', 'add', 'origin', origin]);
    git(work, ['remote', 'add', 'upstream', upstream]);
    git(work, ['push', '-q', 'origin', 'main']);
    git(work, ['push', '-q', 'upstream', 'main']);

    const checkScript = extractRunScript('Check for upstream changes');
    const pushScript = extractRunScript('Push updates');
    const fetchUpstream = () => git(work, ['fetch', 'upstream', 'main', '--tags', '--force']);

    // Upstream tags an already-synced commit: no new upstream/main commit, but
    // origin is missing the tag, so the check must report tag_updates=true.
    git(work, ['tag', 'v1.29.9', m1]);
    git(work, ['push', '-q', 'upstream', 'refs/tags/v1.29.9']);
    fetchUpstream();
    let outputs = runStep(work, checkScript);
    expect(outputs.has_updates).toBe('false');
    expect(outputs.tag_updates).toBe('true');

    // Pushing the tag puts it on origin at HEAD, which triggers release.yml.
    runStep(work, pushScript);
    const originTag = git(root, [
      '--git-dir',
      origin,
      'rev-parse',
      'refs/tags/v1.29.9',
    ]).stdout.trim();
    expect(originTag).toBe(m1);

    // Once origin has the tag, the next sync does not push again.
    fetchUpstream();
    outputs = runStep(work, checkScript);
    expect(outputs.has_updates).toBe('false');
    expect(outputs.tag_updates).toBe('false');

    // A tag on a commit that is not part of HEAD must not be pushed onto HEAD.
    git(work, ['checkout', '-q', '-b', 'side', m1]);
    writeFileSync(join(work, 'side.txt'), 'side\n');
    git(work, ['add', 'side.txt']);
    git(work, ['commit', '-qm', 'SIDE']);
    const side = git(work, ['rev-parse', 'HEAD']).stdout.trim();
    git(work, ['tag', 'v1.30.0', side]);
    git(work, ['push', '-q', 'upstream', 'refs/tags/v1.30.0']);
    git(work, ['checkout', '-q', 'main']);
    fetchUpstream();
    outputs = runStep(work, checkScript);
    expect(outputs.has_updates).toBe('false');
    expect(outputs.tag_updates).toBe('false');

    // With a new upstream/main commit the normal merge path owns the tag push;
    // tag_updates stays false so the tag-only path is not used.
    git(work, ['push', '-q', 'upstream', 'side:main']);
    fetchUpstream();
    outputs = runStep(work, checkScript);
    expect(outputs.has_updates).toBe('true');
    expect(outputs.tag_updates).toBe('false');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

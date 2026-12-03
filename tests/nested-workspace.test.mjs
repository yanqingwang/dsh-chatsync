import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SyncEngine } from '../lib/sync.js';
import { removeFixture } from './helpers/fixture-cleanup.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatsync-nested-'));
  t.after(() => removeFixture(root));
  const home = path.join(root, 'home'),
    project = path.join(root, 'project');
  const nested = path.join(project, 'wk', 'wechat');
  const remote = path.join(root, 'remote.git'),
    globalConfig = path.join(root, 'empty-gitconfig');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(globalConfig, '');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
  for (const key of Object.keys(env))
    if (/^GIT_(?:AUTHOR_|COMMITTER_|CONFIG_(?:COUNT|KEY_|VALUE_))|^EMAIL$/.test(key)) delete env[key];
  const git = (args, cwd = root) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '--bare', '--initial-branch=main', remote]);
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(['init', '-b', 'main'], seed);
  git(['config', 'user.name', 'synthetic seed'], seed);
  git(['config', 'user.email', 'seed@invalid'], seed);
  fs.writeFileSync(path.join(seed, 'main-only.txt'), 'main history stays separate\n');
  git(['add', '.'], seed);
  git(['commit', '-m', 'synthetic main'], seed);
  git(['push', remote, 'main'], seed);
  const engine = new SyncEngine(home, { remote, autoRepo: false });
  engine._gitEnv = env;
  const parentWs = { id: 'parent-ws', title: 'WK', path: project };
  const childWs = { id: 'child-ws', title: 'wechat', path: nested };
  engine.workspaces = () => [parentWs, childWs];
  const sync = (opts = { forceCommit: true }) => engine.syncAllWorkspaces(engine.loadConfig(), 'nested-fixture', opts);
  const remoteBranches = () => git(['--git-dir=' + remote, 'for-each-ref', '--format=%(refname:short)']).split('\n');
  return { root, home, project, nested, remote, git, engine, parentWs, childWs, sync, remoteBranches };
}

test('nested workspace syncs through its parent without blocking', { timeout: 30000 }, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.project, 'root.txt'), 'root file\n');
  fs.writeFileSync(path.join(f.nested, 'app.txt'), 'nested file\n');
  const result = await f.sync();
  assert.deepEqual(result.errors, [], JSON.stringify(result.errors));
  // 只有最外层工作区建立影子仓库并推送;内层不再单独传输
  assert.equal(result.pushed, 1);
  assert.equal(
    f.remoteBranches().filter(b => b.startsWith('ws/')).length,
    1,
    'expected exactly one ws branch: ' + f.remoteBranches().join(','),
  );
  assert.ok(f.remoteBranches().includes('ws/parent-ws'));
  assert.ok(!f.remoteBranches().includes('ws/child-ws'));
  // 内层文件随外层分支上传
  assert.equal(f.git(['--git-dir=' + f.remote, 'show', 'ws/parent-ws:wk/wechat/app.txt']), 'nested file');
  // 结果里说明嵌套关系,不算错误
  assert.equal(result.nested?.length, 1);
  assert.equal(result.nested[0].id, 'child-ws');
  assert.equal(result.nested[0].parentTitle, 'WK');
});

test('nested content changes keep syncing through the parent', { timeout: 30000 }, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.nested, 'app.txt'), 'v1\n');
  const first = await f.sync();
  assert.deepEqual(first.errors, []);
  fs.writeFileSync(path.join(f.nested, 'app.txt'), 'v2\n');
  const second = await f.sync();
  assert.deepEqual(second.errors, [], JSON.stringify(second.errors));
  assert.equal(second.pushed, 1);
  assert.equal(f.git(['--git-dir=' + f.remote, 'show', 'ws/parent-ws:wk/wechat/app.txt']), 'v2');
});

test('two workspaces on the exact same directory still fail loudly', { timeout: 30000 }, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.project, 'root.txt'), 'root file\n');
  const clone = { ...f.childWs, id: 'child-clone', title: 'clone', path: f.project };
  f.engine.workspaces = () => [f.parentWs, clone];
  const result = await f.sync();
  assert.equal(result.errors.length, 2);
  assert.ok(result.errors.every(e => e.error.includes('项目目标目录重叠')));
  assert.equal(result.pushed, 0);
});

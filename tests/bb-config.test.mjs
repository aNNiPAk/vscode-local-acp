import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const run = promisify(execFile);
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));

test('install and uninstall preserve other BB agents and pass JSON as one argument', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'local-acp-bb config '));
  const bb = path.join(temp, 'bb.cmd');
  const program = path.join(temp, 'bb.js');
  const settings = path.join(temp, 'settings.json');
  const connection = path.join(temp, 'LocalACP', 'connection.json');
  t.after(async () => {
    await Promise.all([bb, program, settings].map(file => rm(file, { force: true })));
    await rm(connection, { force: true });
    await rmdir(path.dirname(connection));
    await rmdir(temp);
  });
  const previous = [{ id: 'existing', displayName: 'Agent with "quotes" & spaces', command: 'some.exe', args: ['a b', 'c\u005cd'] }];
  await writeFile(settings, JSON.stringify(previous));
  await writeFile(bb, `@echo off\r\n"${process.execPath}" "${program}" %*\r\n`);
  await writeFile(program, `
const fs = require('node:fs');
const assert = require('node:assert/strict');
const settings = process.env.LOCAL_ACP_TEST_BB_SETTINGS;
const args = process.argv.slice(2);
assert.deepEqual(args.slice(0,4), ['plugin','config','provider-acp','--json']);
if (args.length !== 4) {
  assert.equal(args.length, 7);
  assert.deepEqual(args.slice(4,6), ['set','customAgents']);
  const agents = JSON.parse(args[6]);
  assert.ok(Array.isArray(agents));
  fs.writeFileSync(settings, JSON.stringify(agents));
}
console.log(JSON.stringify({ ok: true, schema: { customAgents: { type: 'string' } },
  values: { customAgents: fs.readFileSync(settings, 'utf8') } }));
`);
  const invoke = (name, extra = []) => run('pwsh.exe', [
    '-NoProfile', '-File', path.join(scripts, name + '-windows.ps1'), '-BbPath', bb, ...extra,
  ], { env: { ...process.env, LOCALAPPDATA: temp, LOCAL_ACP_TEST_BB_SETTINGS: settings }, windowsHide: true });
  const read = async () => JSON.parse(await readFile(settings, 'utf8'));
  const pipe = 'vscode-local-acp-' + '1'.repeat(32);
  await invoke('install', ['-PipeName', pipe, '-WhatIf']);
  assert.deepEqual(await read(), previous);
  await assert.rejects(readFile(connection), { code: 'ENOENT' });
  await invoke('install', ['-PipeName', pipe]);
  const installed = await read();
  assert.deepEqual(installed.slice(0, 1), previous);
  assert.equal(installed[1].id, 'vscode-local');
  assert.equal(installed[1].args[2], pipe);
  assert.ok(installed[1].args.every((argument, index) => index === 2 || path.isAbsolute(argument)));
  assert.deepEqual(installed[1].modelCli.primaryModels, ['vscode-local']);
  const catalog = await run(installed[1].command, installed[1].modelCli.listArgs);
  assert.match(catalog.stdout, /^vscode-local - .+\r?\n$/);
  assert.equal(catalog.stderr, '');
  await invoke('install');
  assert.equal((await read())[1].args[2], pipe);
  assert.deepEqual(JSON.parse(await readFile(connection, 'utf8')), { pipeName: pipe });
  const older = structuredClone(installed);
  older[1].args[0] = path.join(temp, 'older', 'dist', 'acp-agent', 'cli.js');
  older[1].args[2] = 'vscode-local-acp-' + '2'.repeat(32);
  await writeFile(settings, JSON.stringify(older));
  await invoke('install', ['-KeepExisting']);
  assert.deepEqual(await read(), older);
  assert.deepEqual(JSON.parse(await readFile(connection, 'utf8')), { pipeName: older[1].args[2] });
  await writeFile(settings, JSON.stringify(installed));
  await invoke('uninstall');
  assert.deepEqual(await read(), previous);
});

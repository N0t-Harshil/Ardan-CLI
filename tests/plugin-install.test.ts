// Plugin installer: install, load, update and remove, plus published file formats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedPlugins, installPlugin, parseSource, pluginCommand } from '../src/plugins/install.ts';
import { loadAgents, loadCommands, loadSkills, parseFrontmatter, renderCommand } from '../src/plugins/loader.ts';
import { skillTool } from '../src/tools/skillstool.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ardan-install-'));
process.env.ARDAN_CONFIG_DIR = path.join(tmp, 'cfg');
const project = path.join(tmp, 'project');
const yes = async () => true;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const kit = path.join(tmp, 'kit');
write(path.join(kit, '.claude-plugin', 'plugin.json'), '{"name":"My Kit"}');
write(path.join(kit, 'skills', 'pdf', 'SKILL.md'), '---\nname: pdf\ndescription: >\n  Work with\n  PDF files\n---\nRun helper.py\n');
write(path.join(kit, 'commands', 'ship.md'), 'kit version');
write(path.join(kit, 'agents', 'rev.md'), '---\nname: rev\ndescription: "Reviews: code"\nmodel: sonnet\ntools:\n  - Read\n  - Grep\n---\nx');

test('sources: owner/repo, sub-path, git url, folder; anything else is refused', () => {
  assert.deepEqual(parseSource('a/b'), { url: 'https://github.com/a/b.git', subpath: '' });
  assert.deepEqual(parseSource('a/b/skills/x'), { url: 'https://github.com/a/b.git', subpath: 'skills/x' });
  assert.deepEqual(parseSource('https://h.io/r.git#sub'), { url: 'https://h.io/r.git', subpath: 'sub' });
  assert.ok('local' in parseSource('./kit'));
  for (const bad of ['--upload-pack=x/y', 'ext::sh -c x', 'justname', '']) assert.throws(() => parseSource(bad));
});

test('declining installs nothing; accepting makes everything loadable', async () => {
  assert.match(await installPlugin(kit, async () => false), /cancelled/);
  assert.deepEqual(installedPlugins(), []);
  await installPlugin(kit, yes);
  assert.deepEqual(installedPlugins(), ['my-kit']);
  const skill = loadSkills(project).find((s) => s.name === 'pdf');
  assert.equal(skill?.description, 'Work with PDF files');
  const agent = loadAgents(project).find((a) => a.name === 'rev');
  assert.deepEqual([agent?.description, agent?.tools, agent?.model], ['Reviews: code', ['Read', 'Grep'], undefined]);
  const loaded = await skillTool([skill!]).run({ name: 'pdf' }, {} as never);
  assert.ok(loaded.output.includes(skill!.dir), 'the model is told where the helper files are');
});

test('project files win over plugins; update refreshes; remove only takes plain names', async () => {
  write(path.join(project, '.ardan', 'commands', 'ship.md'), 'project version');
  assert.equal(loadCommands(project).find((c) => c.name === 'ship')?.prompt, 'project version');
  write(path.join(kit, 'commands', 'ship.md'), 'kit v2');
  await pluginCommand(['update'], yes);
  assert.equal(loadCommands(tmp).find((c) => c.name === 'ship')?.prompt, 'kit v2');
  await assert.rejects(pluginCommand(['remove', '../cfg'], yes), /invalid plugin name/);
  await pluginCommand(['remove', 'my-kit'], yes);
  assert.equal(loadCommands(tmp).some((c) => c.name === 'ship'), false);
});

test('a single skill folder installs; a repo of plugins lists what can be installed', async () => {
  await installPlugin(path.join(kit, 'skills', 'pdf'), yes);
  assert.ok(loadSkills(project).some((s) => s.name === 'pdf'));
  await assert.rejects(installPlugin(tmp, yes), /kit/);
  assert.ok(loadSkills(project).some((s) => s.name === 'pdf'), 'a failed install leaves the others alone');
});

test('inline !`cmd` runs when allowed and never sees typed arguments', async () => {
  const seen: string[] = [];
  const out = await renderCommand('v=!`echo $1 ok` for $1', 'ARG', tmp, async (command) => Boolean(seen.push(command)));
  assert.deepEqual(seen, ['echo $1 ok']);
  assert.match(out, /ok for ARG$/);
  assert.equal(parseFrontmatter("---\ntools: [Read, Grep]\nname: 'x'\n---\n").data.tools, 'Read, Grep');
});

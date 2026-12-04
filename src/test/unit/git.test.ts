import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Git, IndexEntry } from '../../git';

const git = new Git('git');

// A fresh repo with fixed settings, so the global git config of the machine never changes the result.
function makeRepo(autocrlf = 'false'): { dir: string; sh: (...args: string[]) => string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stage-edit-test-')));
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  sh('init', '-q');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'test');
  sh('config', 'commit.gpgsign', 'false');
  sh('config', 'core.autocrlf', autocrlf);
  return { dir, sh };
}

// Same steps as the extension's save: write the index, then apply the edit to the real file.
async function save(entry: IndexEntry, filePath: string, content: string): Promise<{ conflict: boolean }> {
  const before = await git.readBlob(entry);
  await git.writeIndex(entry, Buffer.from(content));
  const update = await git.updatedWorkingFile(entry, before, Buffer.from(content));
  if (!update.conflict && update.bytes) fs.writeFileSync(filePath, update.bytes);
  return { conflict: update.conflict };
}

async function stagedEntry(filePath: string): Promise<IndexEntry> {
  const entry = await git.indexEntry(filePath);
  assert.ok(entry);
  return entry;
}

test('reads the staged content, not the working file', async () => {
  const { dir, sh } = makeRepo();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'one\n');
  sh('add', '.');
  fs.writeFileSync(file, 'one\nunstaged\n');
  assert.equal((await git.readBlob(await stagedEntry(file))).toString(), 'one\n');
  assert.equal(await git.indexEntry(path.join(dir, 'missing.txt')), undefined);
});

test('save when the real file matches the staged copy updates both', async () => {
  const { dir, sh } = makeRepo();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'a\n// note\nb\n');
  sh('add', '.');
  const result = await save(await stagedEntry(file), file, 'a\nb\n');
  assert.equal(result.conflict, false);
  assert.equal(sh('show', ':a.txt'), 'a\nb\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nb\n');
  assert.equal(sh('status', '--short'), 'A  a.txt\n');
});

test('save keeps unstaged lines in other places of the real file', async () => {
  const { dir, sh } = makeRepo();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, '1\n// note\n2\n3\n4\n5\n6\n');
  sh('add', '.');
  fs.writeFileSync(file, '1\n// note\n2\n3\n4\n5\n6\nunstaged\n');
  const result = await save(await stagedEntry(file), file, '1\n2\n3\n4\n5\n6\n');
  assert.equal(result.conflict, false);
  assert.equal(sh('show', ':a.txt'), '1\n2\n3\n4\n5\n6\n');
  assert.equal(fs.readFileSync(file, 'utf8'), '1\n2\n3\n4\n5\n6\nunstaged\n');
});

test('save with unstaged edits on the same lines leaves the real file alone and reports a conflict', async () => {
  const { dir, sh } = makeRepo();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'a\nb\nc\n');
  sh('add', '.');
  fs.writeFileSync(file, 'a\nB unstaged\nc\n');
  const result = await save(await stagedEntry(file), file, 'a\nB staged\nc\n');
  assert.equal(result.conflict, true);
  assert.equal(sh('show', ':a.txt'), 'a\nB staged\nc\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\nB unstaged\nc\n');
});

test('with core.autocrlf the real file keeps CRLF and the index keeps LF', async () => {
  const { dir, sh } = makeRepo('true');
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'a\r\n// note\r\nb\r\n');
  sh('add', '.');
  assert.equal(sh('show', ':a.txt'), 'a\n// note\nb\n');
  const result = await save(await stagedEntry(file), file, 'a\nb\n');
  assert.equal(result.conflict, false);
  assert.equal(sh('show', ':a.txt'), 'a\nb\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\r\nb\r\n');
  assert.equal(sh('status', '--short'), 'A  a.txt\n');
});

test('a file in a subfolder is saved under its repo path', async () => {
  const { dir, sh } = makeRepo();
  fs.mkdirSync(path.join(dir, 'sub', 'deeper'), { recursive: true });
  const file = path.join(dir, 'sub', 'deeper', 'a.txt');
  fs.writeFileSync(file, 'a\nb\n');
  sh('add', '.');
  const entry = await stagedEntry(file);
  assert.equal(entry.repoPath, 'sub/deeper/a.txt');
  await save(entry, file, 'a\n');
  assert.equal(sh('show', ':sub/deeper/a.txt'), 'a\n');
  assert.equal(sh('ls-files'), 'sub/deeper/a.txt\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a\n');
});

test('the executable bit is kept', async () => {
  const { dir, sh } = makeRepo();
  const file = path.join(dir, 'run.sh');
  fs.writeFileSync(file, 'echo a\necho b\n');
  sh('add', '.');
  sh('update-index', '--chmod=+x', 'run.sh');
  await save(await stagedEntry(file), file, 'echo a\n');
  assert.match(sh('ls-files', '-s', 'run.sh'), /^100755 /);
  assert.equal(sh('show', ':run.sh'), 'echo a\n');
});

test('symlinks, submodules and Git LFS files are unsafe', async () => {
  const { dir, sh } = makeRepo();
  fs.writeFileSync(path.join(dir, 'plain.txt'), 'text\n');
  const target = sh('hash-object', '-w', 'plain.txt').trim();
  sh('update-index', '--add', '--cacheinfo', `120000,${target},link`);
  // Any sha works, the index only stores the commit id of a submodule.
  sh('update-index', '--add', '--cacheinfo', `160000,${target},sub`);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(dir, 'big.bin'), 'pointer\n');
  sh('add', '.gitattributes', 'big.bin', 'plain.txt');
  assert.equal(await git.unsafeKind(await stagedEntry(path.join(dir, 'link'))), 'symlink');
  assert.equal(await git.unsafeKind(await stagedEntry(path.join(dir, 'sub'))), 'submodule');
  assert.equal(await git.unsafeKind(await stagedEntry(path.join(dir, 'big.bin'))), 'Git LFS file');
  assert.equal(await git.unsafeKind(await stagedEntry(path.join(dir, 'plain.txt'))), undefined);
});

test('a file with a merge conflict in the index gives a clear error', async () => {
  const { dir, sh } = makeRepo();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'a\nb\n');
  sh('add', '.');
  sh('commit', '-qm', 'base');
  sh('checkout', '-qb', 'other');
  fs.writeFileSync(file, 'a\nother\n');
  sh('commit', '-qam', 'other');
  sh('checkout', '-q', '-');
  fs.writeFileSync(file, 'a\nmine\n');
  sh('commit', '-qam', 'mine');
  assert.throws(() => sh('merge', 'other'));
  const indexBefore = sh('ls-files', '-s');
  await assert.rejects(git.indexEntry(file), /a\.txt has a merge conflict/);
  assert.equal(sh('ls-files', '-s'), indexBefore);
});

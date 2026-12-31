import { defineConfig } from '@vscode/test-cli';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A fresh repo for each run with staged changes, opened as the test workspace.
const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stage-edit-it-')));
const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim();
const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
git('init', '-q');
git('config', 'user.email', 'test@example.com');
git('config', 'user.name', 'test');
git('config', 'commit.gpgsign', 'false');
git('config', 'core.autocrlf', 'false');
write('a.js', 'function hello() {\n  return 1;\n}\nhello();\n');
write('b.js', 'const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n');
write('target.txt', 'target\n');
write('auto.js', 'const auto = 1;\n');
// The index can hold a symlink on every system, even where git checks symlinks out as plain files.
git('update-index', '--add', '--cacheinfo', `120000,${git('hash-object', '-w', 'a.js')},link`);
git('add', 'a.js', 'b.js', 'target.txt', 'auto.js');
git('commit', '-qm', 'base');
write('a.js', 'function hello() {\n  return 1;\n}\n// added comment\nhello();\n');
write('b.js', 'const one = 1;\nconst two = 2;\n// added comment\nconst three = 3;\nconst four = 4;\n');
write('new.js', 'const added = 1;\n// added comment\n');
write('auto.js', 'const auto = 1;\n// added comment\n');
git('add', 'a.js', 'b.js', 'new.js', 'auto.js');
git('update-index', '--cacheinfo', `120000,${git('hash-object', '-w', 'b.js')},link`);

export default defineConfig({
  files: 'out/test/integration/**/*.test.js',
  workspaceFolder: repo,
  mocha: { ui: 'bdd', timeout: 60000 },
});

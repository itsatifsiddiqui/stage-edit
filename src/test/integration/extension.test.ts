import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { API, GitExtension } from '../../git.d';

const repo = vscode.workspace.workspaceFolders![0].uri.fsPath;
const fileUri = (name: string) => vscode.Uri.file(path.join(repo, name));
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();

async function waitFor<T>(what: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 20000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function diffTab(name: string, scheme: string): vscode.Tab | undefined {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.scheme === scheme && tab.input.modified.fsPath === fileUri(name).fsPath);
}

// Opens HEAD vs index, the same links VS Code uses for a file under "Staged Changes".
async function openStagedDiff(api: API, name: string): Promise<void> {
  const uri = fileUri(name);
  await vscode.commands.executeCommand('vscode.diff', api.toGitUri(uri, 'HEAD'), api.toGitUri(uri, ''), `${name} (Index)`);
}

async function replaceLine(doc: vscode.TextDocument, line: number, text: string | undefined): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  if (text === undefined) edit.delete(doc.uri, doc.lineAt(line).rangeIncludingLineBreak);
  else edit.insert(doc.uri, new vscode.Position(line, 0), text);
  assert.ok(await vscode.workspace.applyEdit(edit));
}

describe('Stage Edit', () => {
  let api: API;

  before(async () => {
    api = vscode.extensions.getExtension<GitExtension>('vscode.git')!.exports.getAPI(1);
    await waitFor('the git repository to open', () => api.repositories.length > 0);
  });

  afterEach(() => vscode.commands.executeCommand('workbench.action.closeAllEditors'));

  it('swaps the staged diff for an editable one, and saving updates the index and the real file', async () => {
    await openStagedDiff(api, 'a.js');
    const tab = await waitFor('the staged tab', () => diffTab('a.js', 'staged'));
    assert.equal(diffTab('a.js', 'git'), undefined);
    const stagedUri = (tab.input as vscode.TabInputTextDiff).modified;

    const doc = await vscode.workspace.openTextDocument(stagedUri);
    assert.equal(doc.getText(), 'function hello() {\n  return 1;\n}\n// added comment\nhello();\n');
    await replaceLine(doc, 3, undefined);
    assert.ok(await doc.save());

    const committed = 'function hello() {\n  return 1;\n}\nhello();\n';
    assert.equal(git('show', ':a.js'), committed);
    assert.equal(fs.readFileSync(fileUri('a.js').fsPath, 'utf8'), committed);
  });

  it('reloads an open staged copy when the index changes outside', async () => {
    const stagedUri = fileUri('a.js').with({ scheme: 'staged' });
    const doc = await vscode.workspace.openTextDocument(stagedUri);
    await vscode.window.showTextDocument(doc);
    const mtimeBefore = (await vscode.workspace.fs.stat(stagedUri)).mtime;

    const outside = 'function hello() {\n  return 1;\n}\nhello();\nhello();\n';
    fs.writeFileSync(fileUri('a.js').fsPath, outside);
    git('add', 'a.js');
    // The git extension waits for window focus before it rescans, and a test window may not have focus.
    await api.repositories[0].status();

    assert.notEqual((await vscode.workspace.fs.stat(stagedUri)).mtime, mtimeBefore);
    await waitFor('the staged copy to reload', () => doc.getText() === outside);
  });

  it('merges into the real file when it is open with unsaved edits, then saves it', async () => {
    const real = await vscode.workspace.openTextDocument(fileUri('b.js'));
    await replaceLine(real, 5, 'const five = 5;\n');
    assert.ok(real.isDirty);

    await openStagedDiff(api, 'b.js');
    const tab = await waitFor('the staged tab', () => diffTab('b.js', 'staged'));
    const doc = await vscode.workspace.openTextDocument((tab.input as vscode.TabInputTextDiff).modified);
    await replaceLine(doc, 2, undefined);
    assert.ok(await doc.save());

    assert.equal(git('show', ':b.js'), 'const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\n');
    const expected = 'const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\nconst five = 5;\n';
    assert.equal(real.isDirty, false);
    assert.equal(real.getText(), expected);
    assert.equal(fs.readFileSync(fileUri('b.js').fsPath, 'utf8'), expected);
  });

  it('swaps a newly added staged file for an editable one', async () => {
    // A new file has no HEAD side, so VS Code opens the index copy on its own, not as a diff.
    await vscode.commands.executeCommand('vscode.open', api.toGitUri(fileUri('new.js'), ''));
    const tab = await waitFor('the staged tab', () =>
      vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .find((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === 'staged' && tab.input.uri.fsPath === fileUri('new.js').fsPath),
    );
    const doc = await vscode.workspace.openTextDocument((tab.input as vscode.TabInputText).uri);
    await replaceLine(doc, 1, undefined);
    assert.ok(await doc.save());

    assert.equal(git('show', ':new.js'), 'const added = 1;\n');
    assert.equal(fs.readFileSync(fileUri('new.js').fsPath, 'utf8'), 'const added = 1;\n');
  });

  it('leaves a staged symlink read-only', async () => {
    await openStagedDiff(api, 'link');
    await waitFor('the git diff tab', () => diffTab('link', 'git'));
    // Give the extension time to swap it, which it must not do.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.ok(diffTab('link', 'git'));
    assert.equal(diffTab('link', 'staged'), undefined);
    await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(fileUri('link').with({ scheme: 'staged' }), Buffer.from('x'))));
  });

  it('finds the definition from the staged copy through the real file', async () => {
    const stagedUri = fileUri('a.js').with({ scheme: 'staged' });
    const doc = await vscode.workspace.openTextDocument(stagedUri);
    await vscode.window.showTextDocument(doc);
    const callLine = doc.getText().split('\n').indexOf('hello();');
    const locations = await waitFor(
      'a definition',
      async () => {
        const found = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', stagedUri, new vscode.Position(callLine, 1));
        return found.length > 0 ? found : undefined;
      },
      45000,
    );
    // Other providers may answer for the staged copy itself, so look for the answer from the real file.
    const fromRealFile = locations.find((location) => {
      const uri = 'targetUri' in location ? location.targetUri : location.uri;
      const range = 'targetRange' in location ? location.targetRange : location.range;
      return uri.toString() === fileUri('a.js').toString() && range.start.line === 0;
    });
    assert.ok(fromRealFile, JSON.stringify(locations));
  });

  describe('with Auto Save', () => {
    const files = () => vscode.workspace.getConfiguration('files');

    after(async () => {
      await files().update('autoSave', undefined, vscode.ConfigurationTarget.Global);
      await files().update('autoSaveDelay', undefined, vscode.ConfigurationTarget.Global);
    });

    async function editStagedAutoJs(line: number, text: string | undefined): Promise<vscode.TextDocument> {
      await openStagedDiff(api, 'auto.js');
      const tab = await waitFor('the staged tab', () => diffTab('auto.js', 'staged'));
      const doc = await vscode.workspace.openTextDocument((tab.input as vscode.TabInputTextDiff).modified);
      await replaceLine(doc, line, text);
      return doc;
    }

    it('saves the staged copy after a delay, without an explicit save', async () => {
      await files().update('autoSave', 'afterDelay', vscode.ConfigurationTarget.Global);
      await files().update('autoSaveDelay', 300, vscode.ConfigurationTarget.Global);
      const doc = await editStagedAutoJs(1, undefined);

      const expected = 'const auto = 1;\n';
      await waitFor('the index to get the edit', () => git('show', ':auto.js') === expected);
      await waitFor('the real file to get the edit', () => fs.readFileSync(fileUri('auto.js').fsPath, 'utf8') === expected);
      await waitFor('the staged copy to be saved', () => !doc.isDirty);
    });

    it('saves the staged copy when focus moves to another editor', async () => {
      await files().update('autoSave', 'onFocusChange', vscode.ConfigurationTarget.Global);
      const doc = await editStagedAutoJs(1, 'const focus = 2;\n');
      // Check it stays unsaved first, so the save below can only come from the focus change.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.ok(doc.isDirty);
      await vscode.window.showTextDocument(fileUri('target.txt'));

      const expected = 'const auto = 1;\nconst focus = 2;\n';
      await waitFor('the index to get the edit', () => git('show', ':auto.js') === expected);
      await waitFor('the real file to get the edit', () => fs.readFileSync(fileUri('auto.js').fsPath, 'utf8') === expected);
      await waitFor('the staged copy to be saved', () => !doc.isDirty);
    });
  });
});

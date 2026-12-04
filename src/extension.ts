import * as path from 'path';
import * as vscode from 'vscode';
import type { API, GitExtension } from './git.d';
import { Git, IndexEntry } from './git';

// A staged:/abs/path uri is the index copy of the file at /abs/path.
class StagedFileSystem implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  private readonly seen = new Map<string, { sha: string; mtime: number }>();

  constructor(private readonly git: Git) {}

  // mtime moves when the staged copy changes, so VS Code warns before a save overwrites a newer `git add`.
  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { sha } = await this.entry(uri);
    let seen = this.seen.get(uri.fsPath);
    if (!seen || seen.sha !== sha) this.seen.set(uri.fsPath, (seen = { sha, mtime: Date.now() }));
    return { type: vscode.FileType.File, ctime: 0, mtime: seen.mtime, size: 0 };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.git.readBlob(await this.entry(uri));
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const entry = await this.entry(uri);
    if (await this.git.unsafeKind(entry)) throw vscode.FileSystemError.NoPermissions(uri);
    const before = await this.git.readBlob(entry);
    const sha = await this.git.writeIndex(entry, content);
    this.seen.set(uri.fsPath, { sha, mtime: Date.now() });
    this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    try {
      await this.updateWorkingFile(entry, vscode.Uri.file(uri.fsPath), before, content);
    } catch (err) {
      vscode.window.showErrorMessage(`Stage Edit: saved the staged copy, but could not update the real file: ${(err as Error).message}`);
    }
  }

  // Tells VS Code to reload open staged copies after a `git add` or similar outside this extension.
  refreshOpenDocuments(): void {
    const changes = vscode.workspace.textDocuments
      .filter((doc) => doc.uri.scheme === 'staged')
      .map((doc) => ({ type: vscode.FileChangeType.Changed, uri: doc.uri }));
    if (changes.length > 0) this.emitter.fire(changes);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }
  readDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  delete(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  rename(): never {
    throw vscode.FileSystemError.NoPermissions();
  }

  private async entry(uri: vscode.Uri): Promise<IndexEntry> {
    const entry = await this.git.indexEntry(uri.fsPath);
    if (!entry) throw vscode.FileSystemError.FileNotFound(uri);
    return entry;
  }

  // Business Rule: a saved staged edit always reaches the real file too, keeping its unstaged edits, unless they touch the same lines.
  private async updateWorkingFile(entry: IndexEntry, fileUri: vscode.Uri, before: Uint8Array, after: Uint8Array): Promise<void> {
    const conflictMessage = 'Stage Edit: saved the staged copy, but your unstaged edits touch the same lines, so the real file was not changed.';
    const doc = vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.toString() === fileUri.toString());
    if (!doc) {
      const update = await this.git.updatedWorkingFile(entry, before, after);
      if (update.conflict) return void vscode.window.showWarningMessage(conflictMessage);
      if (update.bytes) await vscode.workspace.fs.writeFile(fileUri, update.bytes);
      return;
    }
    // The tab has unsaved edits, so merge into its text and save it, keeping both the edits and the staged change.
    const current = Buffer.from(doc.getText().replace(/\r\n/g, '\n'));
    const result = await this.git.merge3(entry, current, before, after);
    if (result.conflict) return void vscode.window.showWarningMessage(conflictMessage);
    if (result.merged.equals(current)) return;
    let text = result.merged.toString();
    if (doc.eol === vscode.EndOfLine.CRLF) text = text.replace(/\n/g, '\r\n');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(fileUri, new vscode.Range(0, 0, doc.lineCount, 0), text);
    await vscode.workspace.applyEdit(edit);
    await doc.save();
  }
}

// Language servers only know real files, so ask them about the same line in the real file.
// ponytail: finds the line by its text, the nearest match wins; fails only when the line is not in the real file at all.
const definitionProvider: vscode.DefinitionProvider = {
  async provideDefinition(doc, position) {
    const fileUri = vscode.Uri.file(doc.uri.fsPath);
    const file = await vscode.workspace.openTextDocument(fileUri);
    const text = doc.lineAt(position.line).text;
    for (let step = 0; step < file.lineCount; step++) {
      for (const line of [position.line - step, position.line + step]) {
        if (line < 0 || line >= file.lineCount || file.lineAt(line).text !== text) continue;
        return vscode.commands.executeCommand<vscode.Location[]>('vscode.executeDefinitionProvider', fileUri, new vscode.Position(line, position.character));
      }
    }
    return undefined;
  },
};

// Clicking a file under "Staged Changes" opens HEAD vs index, both read only. Swap it for HEAD vs our editable index copy.
// A newly added file has no HEAD side, so VS Code opens the index copy alone; swap that for our copy alone.
async function swapStagedDiff(api: API, git: Git, tab: vscode.Tab): Promise<void> {
  const input = tab.input;
  const isDiff = input instanceof vscode.TabInputTextDiff;
  const indexUri = isDiff ? input.modified : input instanceof vscode.TabInputText ? input.uri : undefined;
  if (indexUri?.scheme !== 'git') return;
  const file = vscode.Uri.file(indexUri.fsPath);
  if (api.toGitUri(file, '').toString() !== indexUri.toString()) return;
  const entry = await git.indexEntry(file.fsPath);
  if (!entry) return;
  const unsafe = await git.unsafeKind(entry);
  if (unsafe) return void vscode.window.setStatusBarMessage(`Stage Edit: ${entry.name} is a ${unsafe}, so it stays read-only`, 5000);
  const staged = file.with({ scheme: 'staged' });
  const options = { viewColumn: tab.group.viewColumn, preview: tab.isPreview };
  if (isDiff) {
    await vscode.commands.executeCommand('vscode.diff', input.original, staged, `${entry.name} (HEAD ↔ Staged, editable)`, options);
  } else {
    await vscode.window.showTextDocument(staged, options);
  }
  await vscode.window.tabGroups.close(tab);
}

export function activate(context: vscode.ExtensionContext): void {
  const gitExtension = vscode.extensions.getExtension<GitExtension>('vscode.git')!.exports;
  // The user turned off VS Code's Git support, so there is nothing to edit.
  if (!gitExtension.enabled) return;
  const api = gitExtension.getAPI(1);
  const git = new Git(api.git.path);
  const fileSystem = new StagedFileSystem(git);
  const watchRepository = (repository: { state: { onDidChange: vscode.Event<void> } }) =>
    context.subscriptions.push(repository.state.onDidChange(() => fileSystem.refreshOpenDocuments()));
  api.repositories.forEach(watchRepository);

  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider('staged', fileSystem, { isCaseSensitive: true }),
    vscode.languages.registerDefinitionProvider({ scheme: 'staged' }, definitionProvider),
    api.onDidOpenRepository(watchRepository),
    vscode.window.tabGroups.onDidChangeTabs((event) => {
      for (const tab of [...event.opened, ...event.changed]) {
        swapStagedDiff(api, git, tab).catch((err: Error) => vscode.window.showErrorMessage(`Stage Edit: ${err.message}`));
      }
    }),
  );
}

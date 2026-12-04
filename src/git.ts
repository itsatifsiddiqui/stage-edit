import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface IndexEntry {
  cwd: string;
  name: string;
  mode: string;
  sha: string;
  repoPath: string;
}

export type UnsafeKind = 'symlink' | 'submodule' | 'Git LFS file';

export type MergeResult = { conflict: true } | { conflict: false; merged: Buffer };

// bytes is undefined when the working file already has the change.
export type WorkingFileUpdate = { conflict: true } | { conflict: false; bytes: Buffer | undefined };

class GitError extends Error {
  constructor(message: string, readonly exitCode: number | undefined) {
    super(message);
  }
}

export class Git {
  private readonly prefixes = new Map<string, string>();

  constructor(private readonly gitPath: string) {}

  run(cwd: string, args: string[], input?: Uint8Array): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      // Literal pathspecs, so a file named like `a[1].ts` never matches other files.
      const env = { ...process.env, GIT_LITERAL_PATHSPECS: '1' };
      const child = execFile(this.gitPath, args, { cwd, env, encoding: 'buffer', maxBuffer: 256 << 20 }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const code = typeof err.code === 'number' ? err.code : undefined;
        reject(new GitError(stderr.toString().trim() || err.message, code));
      });
      child.stdin?.end(input);
    });
  }

  // Returns undefined when the file has no entry in the index.
  async indexEntry(filePath: string): Promise<IndexEntry | undefined> {
    const cwd = path.dirname(filePath);
    const name = path.basename(filePath);
    const lines = (await this.run(cwd, ['ls-files', '-s', '--', name])).toString().split('\n').filter(Boolean);
    if (lines.length === 0) return undefined;
    const [mode, sha, stage] = lines[0].split('\t')[0].split(' ');
    // Writing would silently resolve the conflict, so refuse until the merge is finished.
    if (stage !== '0') throw new Error(`${name} has a merge conflict. Finish the merge first, then edit the staged copy.`);
    return { cwd, name, mode, sha, repoPath: (await this.prefix(cwd)) + name };
  }

  async unsafeKind(entry: IndexEntry): Promise<UnsafeKind | undefined> {
    if (entry.mode === '120000') return 'symlink';
    if (entry.mode === '160000') return 'submodule';
    const attr = (await this.run(entry.cwd, ['check-attr', 'filter', '--', entry.name])).toString().trim();
    if (attr.endsWith(': filter: lfs')) return 'Git LFS file';
    return undefined;
  }

  readBlob(entry: IndexEntry, sha = entry.sha): Promise<Buffer> {
    return this.run(entry.cwd, ['cat-file', 'blob', sha]);
  }

  // Returns the new blob sha.
  async writeIndex(entry: IndexEntry, content: Uint8Array): Promise<string> {
    const sha = await this.hashClean(entry, content);
    await this.run(entry.cwd, ['update-index', '--cacheinfo', `${entry.mode},${sha},${entry.repoPath}`]);
    return sha;
  }

  // Works out the working file after applying the staged edit (base -> other) on top of it.
  async updatedWorkingFile(entry: IndexEntry, base: Uint8Array, other: Uint8Array): Promise<WorkingFileUpdate> {
    // Read through git's clean filters, so CRLF and other filters line up with the index.
    const current = await this.readBlob(entry, await this.run(entry.cwd, ['hash-object', '-w', '--path', entry.name, '--', entry.name]).then(trim));
    const result = await this.merge3(entry, current, base, other);
    if (result.conflict) return result;
    if (result.merged.equals(current)) return { conflict: false, bytes: undefined };
    return { conflict: false, bytes: await this.smudge(entry, result.merged) };
  }

  // Turns index content back into working file bytes, e.g. LF to CRLF with core.autocrlf.
  async smudge(entry: IndexEntry, content: Uint8Array): Promise<Buffer> {
    return this.run(entry.cwd, ['cat-file', '--filters', `--path=${entry.repoPath}`, await this.hashClean(entry, content)]);
  }

  // Applies the base -> other change on top of current.
  async merge3(entry: IndexEntry, current: Uint8Array, base: Uint8Array, other: Uint8Array): Promise<MergeResult> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage-edit-'));
    try {
      const files = ['current', 'base', 'other'].map((name) => path.join(dir, name));
      await Promise.all([current, base, other].map((content, i) => fs.writeFile(files[i], content)));
      return { conflict: false, merged: await this.run(entry.cwd, ['merge-file', '-p', ...files]) };
    } catch (err) {
      // merge-file exits with the number of conflicts, and a negative number (255) on errors.
      const code = err instanceof GitError ? err.exitCode : undefined;
      if (code !== undefined && code > 0 && code < 128) return { conflict: true };
      throw err;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  private hashClean(entry: IndexEntry, content: Uint8Array): Promise<string> {
    return this.run(entry.cwd, ['hash-object', '-w', '--stdin', '--path', entry.name], content).then(trim);
  }

  private async prefix(cwd: string): Promise<string> {
    let prefix = this.prefixes.get(cwd);
    if (prefix === undefined) {
      prefix = (await this.run(cwd, ['rev-parse', '--show-prefix'])).toString().trim();
      this.prefixes.set(cwd, prefix);
    }
    return prefix;
  }
}

function trim(output: Buffer): string {
  return output.toString().trim();
}

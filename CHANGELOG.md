# Changelog

## 0.1.1

- New versions are now published automatically. No change in how the extension works.

## 0.1.0

- Click a file under Staged Changes to get an editable staged copy, saved straight into the git index.
- Newly added staged files open as an editable staged copy too.
- Saving also applies the edit to the real file, keeping unstaged edits, and saves the file if it is open with unsaved edits.
- Same-line conflicts leave the real file alone and show a warning.
- Git LFS files, symlinks and submodules stay read-only.
- Keeps Windows line endings and other git filters right.
- Clear message for files with a merge conflict.
- Open staged copies reload when the index changes outside VS Code.
- Go to Definition works in the staged copy.
- Uses the git that VS Code's Git extension uses, and runs on the remote side in Remote SSH, WSL and Dev Containers.

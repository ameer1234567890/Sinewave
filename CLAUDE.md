# Notes for AI coding assistants

Read the Development and Contributing sections of [README.md](README.md) first; their rules apply to you too.

- **Don't change the version**: `player/version.js` and `server/package.json` hold a placeholder, and the real version is stamped from the git tag when the Docker image is built (see "Versions and releases" in README.md).
- `main` is protected: work on a branch, open a pull request, and wait for the checks to pass.
- Run `cd server && npm test` before pushing; run the e2e test (`e2e/`) when you change the player, pairing, playlists or offline behaviour.

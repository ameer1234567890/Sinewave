import { createRequire } from 'node:module';

/**
 * Turn a package.json "repository" value (a URL string or { url }) into a plain https web address
 * without a trailing slash, or '' when it isn't one. The dashboard links the version to it.
 */
export function cleanRepoUrl(value) {
  const raw = typeof value === 'string' ? value : value?.url;
  const url = String(raw ?? '').trim().replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return /^https:\/\/[A-Za-z0-9._~\-/]+$/.test(url) ? url : '';
}

// Where the project lives on the web: the "repository" in package.json. Docker builds from CI set it
// to the repository they were built from (see the Dockerfile), so a fork's image links to the fork.
export const REPO_URL = cleanRepoUrl(createRequire(import.meta.url)('../package.json').repository);

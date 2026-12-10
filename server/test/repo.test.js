// Unit tests for the repository address the dashboard links the version to. Run with: npm test (from server/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPO_URL, cleanRepoUrl } from '../src/repo.js';

test('repository addresses are cleaned to a plain https web address, or dropped', () => {
  assert.equal(cleanRepoUrl('https://github.com/me/Sinewave'), 'https://github.com/me/Sinewave');
  assert.equal(cleanRepoUrl('git+https://github.com/me/Sinewave.git'), 'https://github.com/me/Sinewave');
  assert.equal(cleanRepoUrl({ type: 'git', url: 'https://github.com/me/Sinewave/' }), 'https://github.com/me/Sinewave');
  for (const bad of ['', undefined, null, 'http://github.com/me/x', 'javascript:alert(1)', 'https://x.com/a"onmouseover="y', 'github:me/Sinewave', 42]) {
    assert.equal(cleanRepoUrl(bad), '', `rejects ${bad}`);
  }
});

test('the repository address from package.json is available to the dashboard', () => {
  // Whatever repository package.json names (a fork changes it), it must come out as a usable https address.
  assert.match(REPO_URL, /^https:\/\/[^\s"']+$/);
});

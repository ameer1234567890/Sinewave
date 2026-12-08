/*
 * The Sinewave version. This is the ONE place it lives: the player, the dashboard and the
 * server all read it from here, so they always agree.
 *
 * In the repository it is only a placeholder. The real number comes from the git tag
 * (v0.8.0 -> 0.8.0): the Docker build stamps it into this file and into server/package.json
 * (see the Dockerfile and CONTRIBUTING.md). Don't change it in pull requests.
 */
(function (root, version) {
  if (typeof module === 'object' && module.exports) module.exports = version;
  else root.SINEWAVE_VERSION = version;
})(typeof self !== 'undefined' ? self : this, '0.0.0-dev');

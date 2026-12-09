// version.ts — this package's version as a plain literal, never read from package.json at
// runtime: the SDK runs inside customers' apps, and a bundled or edge-runtime build has no
// package.json beside it to read. Bump it together with package.json; a test in
// request-shaping.test.ts fails the moment the two disagree.
export const SDK_VERSION = '1.0.0-beta.15';

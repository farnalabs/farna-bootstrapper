import { dirname, join } from 'node:path';

// Node refuses to spawn `npm.cmd` without a shell, so on Windows run npm's own
// entry point with this Node instead. Spread the arguments after `NPM_PREFIX`.
export const [NPM, NPM_PREFIX]: readonly [string, readonly string[]] =
  process.platform === 'win32'
    ? [
        process.execPath,
        [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')],
      ]
    : ['npm', []];

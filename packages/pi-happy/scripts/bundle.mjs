#!/usr/bin/env node
// Builds the installable pi package into dist/package/:
//
//   package.json  name, version, pi manifest, peerDependencies, NO dependencies
//   index.js      one ESM bundle of extensions/index.ts, every workspace and
//                 npm dependency inlined
//   README.md, CHANGELOG.md, LICENSE
//
// Only pi's host-provided packages (see pi's docs/packages.md) and node: builtins
// may stay imports; the build fails on anything else, because a bare import the
// installed package cannot resolve breaks pi-happy at load time on every machine
// that installs it.
//
// esbuild comes from the workspace (pnpm hoists it, .npmrc shamefully-hoist). The
// workspace packages must have been built first (happy-wire and happy-agent are
// consumed through their dist/); the `bundle` npm script does that.

import { builtinModules } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '..', '..');
const outDir = join(packageRoot, 'dist', 'package');

/** Provided by pi to every extension; must never be bundled or listed in dependencies. */
export const HOST_PROVIDED = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui',
  'typebox',
];

const packageName = (specifier) =>
  specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];

/**
 * Optional native add-ons that a bundled dependency tries to load inside a
 * try/catch (or only on a code path that reports the missing module). Not
 * installed with the package; each one is allowed by name, with the reason.
 */
export const OPTIONAL_UNBUNDLED = {
  bufferutil: 'ws speed-up, required in try/catch',
  'utf-8-validate': 'ws speed-up, required in try/catch',
  kerberos: 'https-proxy-agent Negotiate proxy auth, errors only when that auth is used',
};

export function isAllowedImport(specifier) {
  if (specifier.startsWith('node:')) return true;
  if (Object.hasOwn(OPTIONAL_UNBUNDLED, specifier)) return true;
  if (builtinModules.includes(specifier)) return true;
  return HOST_PROVIDED.includes(packageName(specifier));
}

/**
 * Every module specifier the bundle can load at runtime: esbuild's own record of
 * external imports, plus a scan of the output for require("x") / import("x") /
 * `from "x"`, which also catches optional requires esbuild leaves in place.
 * Relative specifiers are not a thing in a single-file bundle.
 */
export function findBareImports(code) {
  const found = new Set();
  // Comments mention modules too (JSDoc `import('./get')` types).
  code = code.split('\n').filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
  const patterns = [
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /^\s*import\s[^"';]*?["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /^\s*export\s[^"';]*?\sfrom\s*["']([^"']+)["']/gm,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) found.add(match[1]);
  }
  return [...found];
}

async function loadEsbuild() {
  try {
    return await import('esbuild');
  } catch (error) {
    throw new Error(`esbuild is not installed in the workspace (run pnpm install): ${error.message}`);
  }
}

async function main() {
  const source = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  const { build } = await loadEsbuild();

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const result = await build({
    entryPoints: [join(packageRoot, 'extensions', 'index.ts')],
    outfile: join(outDir, 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: HOST_PROVIDED.flatMap(name => [name, `${name}/*`]),
    // CommonJS dependencies (axios, socket.io-client, ws) call require() on node
    // builtins; an ES module has no require, so give the bundle one.
    banner: {
      js: "import { createRequire as __piHappyCreateRequire } from 'node:module';\nconst require = __piHappyCreateRequire(import.meta.url);",
    },
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    sourcemap: false,
  });

  const code = readFileSync(join(outDir, 'index.js'), 'utf8');
  const specifiers = new Set(findBareImports(code));
  for (const output of Object.values(result.metafile.outputs)) {
    for (const entry of output.imports) specifiers.add(entry.path);
  }
  const external = [...specifiers].sort();
  const forbidden = external.filter(specifier => !isAllowedImport(specifier));
  if (forbidden.length > 0) {
    throw new Error(`dist/package/index.js imports modules that are not bundled and not provided by pi: ${forbidden.join(', ')}`);
  }

  const peerDependencies = {
    '@earendil-works/pi-coding-agent': '*',
    ...Object.fromEntries(
      [...new Set(external.map(packageName))].filter(name => HOST_PROVIDED.includes(name)).map(name => [name, '*']),
    ),
  };

  const manifest = {
    name: 'pi-happy',
    version: source.version,
    description: source.description,
    type: 'module',
    license: 'MIT',
    keywords: ['pi-package'],
    repository: { type: 'git', url: 'git+https://github.com/Ansarac/pi-happy.git' },
    engines: { node: '>=20' },
    pi: { extensions: ['./index.js'] },
    peerDependencies,
  };
  writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  copyFileSync(join(packageRoot, 'README.md'), join(outDir, 'README.md'));
  copyFileSync(join(packageRoot, 'CHANGELOG.md'), join(outDir, 'CHANGELOG.md'));
  const license = join(repoRoot, 'LICENSE');
  if (existsSync(license)) copyFileSync(license, join(outDir, 'LICENSE'));

  const changelog = readFileSync(join(outDir, 'CHANGELOG.md'), 'utf8');
  if (!changelog.includes(`## [${source.version}]`)) {
    throw new Error(`CHANGELOG.md has no "## [${source.version}]" entry`);
  }

  const kib = (statSync(join(outDir, 'index.js')).size / 1024).toFixed(0);
  console.log(`pi-happy ${source.version} bundled to ${outDir}`);
  console.log(`  index.js: ${kib} KiB`);
  const builtins = external.filter(specifier => specifier.startsWith('node:') || builtinModules.includes(specifier));
  const others = external.filter(specifier => !builtins.includes(specifier));
  console.log(`  external imports: ${builtins.length} node builtins${others.length ? `, ${others.join(', ')}` : ''}`);
  const optional = external.filter(specifier => Object.hasOwn(OPTIONAL_UNBUNDLED, specifier));
  if (optional.length > 0) console.log(`  of which optional, not installed: ${optional.join(', ')}`);
  console.log(`  peerDependencies: ${Object.keys(peerDependencies).join(', ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`bundle failed: ${error.message}`);
    process.exit(1);
  });
}

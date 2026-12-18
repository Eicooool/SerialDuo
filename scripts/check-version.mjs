import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const json = path => JSON.parse(read(path));
const version = read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"$/m)?.[1];
if (!version) throw new Error('Missing SerialDuo package version in Cargo.toml');

const registry = json('server.json');
const sources = {
  'src-tauri/Cargo.lock': read('src-tauri/Cargo.lock').match(/^name = "serialduo"\r?\nversion = "([^"]+)"/m)?.[1],
  'packaging/mcpb/manifest.json': json('packaging/mcpb/manifest.json').version,
  'server.json': registry.version,
  'server.json MCPB URL': registry.packages.find(p => p.registryType === 'mcpb')?.identifier
    .match(/\/download\/v([^/]+)\/serialduo-mcp-win32\.mcpb$/)?.[1],
};
if (!process.argv.includes('--backend')) {
  const lock = json('package-lock.json');
  Object.assign(sources, {
    'package.json': json('package.json').version,
    'package-lock.json': lock.version,
    'package-lock.json root': lock.packages[''].version,
    'src-tauri/tauri.conf.json': json('src-tauri/tauri.conf.json').version,
    'CHANGELOG.md': read('CHANGELOG.md').match(/^## \[?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)/m)?.[1],
  });
}
for (const [path, actual] of Object.entries(sources)) {
  if (actual !== version) {
    console.error(path + ' has ' + (actual ?? 'no version') + ', expected ' + version);
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log('SerialDuo ' + version + ' version checks passed.');

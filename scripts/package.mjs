import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const root = fileURLToPath(new URL('..', import.meta.url));
const target = process.argv[2] || process.platform + '-' + process.arch;
if (!['darwin-arm64', 'darwin-x64', 'win32-x64'].includes(target)) throw new Error('Unsupported package target');
const [platform, arch] = target.split('-');
if (platform === 'darwin' && process.platform !== 'darwin') throw new Error('Build macOS apps on macOS.');
const python = process.platform === 'win32' ? 'python' : 'python3';
execFileSync(python, ['scripts/engine.py', target], { cwd: root, stdio: 'inherit' });
const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const build = path.join(root, '.build', target);
const staging = path.join(build, 'app-source');
const engine = path.join(build, 'engine');
const out = path.join(root, 'out');
await fs.rm(staging, { recursive: true, force: true });
await fs.mkdir(staging, { recursive: true });
await fs.cp(path.join(root, 'app'), path.join(staging, 'app'), { recursive: true });
await fs.writeFile(path.join(staging, 'package.json'), JSON.stringify({
  name: metadata.name, productName: metadata.productName, version: metadata.version, main: metadata.main
}));
for (const dependency of Object.keys(metadata.dependencies)) {
  await fs.cp(path.join(root, 'node_modules', dependency), path.join(staging, 'node_modules', dependency), { recursive: true });
}
await fs.cp(path.join(root, 'vendor', target), engine, { recursive: true });
const [directory] = await packager({
  dir: staging, out, platform, arch, name: metadata.productName, appBundleId: 'io.github.dxexvx.courierpair',
  electronVersion: metadata.devDependencies.electron, asar: true, prune: false, overwrite: true,
  appVersion: metadata.version, extraResource: [engine], icon: path.join(root, 'assets', 'CourierPair'),
  ...(platform === 'darwin' && { extendInfo: {
    NSLocalNetworkUsageDescription: '승인한 기기와 직접 연결해 선택한 파일과 폴더를 전송합니다.',
    NSDownloadsFolderUsageDescription: '받은 파일을 다운로드 폴더의 Courier Pair에 저장합니다.'
  } })
});
const base = 'Courier-Pair-' + (platform === 'darwin' ? 'macOS' : 'Windows') + '-' + arch;
const zip = path.join(out, base + '.zip');
await fs.rm(zip, { force: true });
if (platform === 'darwin') {
  const app = path.join(directory, 'Courier Pair.app');
  for (const name of ['LICENSE', 'LICENSES.chromium.html']) {
    await fs.copyFile(path.join(directory, name), path.join(app, 'Contents', 'Resources', name));
  }
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
} else {
  execFileSync(python, ['-m', 'zipfile', '-c', zip, path.basename(directory)], { cwd: path.dirname(directory) });
}
const digest = createHash('sha256');
for await (const chunk of createReadStream(zip)) digest.update(chunk);
await fs.writeFile(zip + '.sha256', digest.digest('hex') + '  ' + path.basename(zip) + '\n');
console.log('Built ' + path.basename(zip));

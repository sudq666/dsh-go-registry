// 由 import 工作流调用：把已下载的 tgz 放进 registry/v/<version>/，并生成 npm 兼容 packument
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [name, version, tgzPath, pkgPath] = process.argv.slice(2);
if (!name || !version || !tgzPath || !pkgPath) {
  console.error('usage: make-packument.mjs <name> <version> <tgz> <package.json>');
  process.exit(2);
}

const repo = process.env.GITHUB_REPOSITORY;
if (!repo) {
  console.error('GITHUB_REPOSITORY 缺失');
  process.exit(2);
}

const bytes = readFileSync(tgzPath);
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

const dist = {
  tarball: `https://raw.githubusercontent.com/${repo}/main/registry/v/${version}/${name}-${version}.tgz`,
  integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  shasum: createHash('sha1').update(bytes).digest('hex'),
};

const docPath = `registry/${name}`;
let doc = { name, 'dist-tags': {}, versions: {} };
try {
  doc = JSON.parse(readFileSync(docPath, 'utf8'));
} catch {
  // 首次发布，用空骨架
}

doc.name = name;
doc['dist-tags'] = { ...(doc['dist-tags'] || {}), latest: version };
doc.versions = { ...(doc.versions || {}), [version]: { ...pkg, dist } };

writeFileSync(docPath, JSON.stringify(doc, null, 2) + '\n');
console.log(`registry/${name} <- ${version} (${bytes.length} B)`);

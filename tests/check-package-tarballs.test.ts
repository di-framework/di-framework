import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findLicenseIssues,
  LICENSE_FILES,
  parseNpmPackJson,
} from '../scripts/check-package-tarballs';
import { getWorkspacePackages } from '../scripts/coverage-mapping';

describe('parseNpmPackJson', () => {
  const sample = {
    id: '@di-framework/http@5.2.1',
    name: '@di-framework/http',
    version: '5.2.1',
    filename: 'di-framework-http-5.2.1.tgz',
    size: 100,
    unpackedSize: 200,
    entryCount: 1,
    files: [{ path: 'package.json', size: 10 }],
  };

  it('accepts npm 10 array output', () => {
    expect(parseNpmPackJson(JSON.stringify([sample]))).toEqual(sample);
  });

  it('accepts npm 11 object output', () => {
    expect(parseNpmPackJson(JSON.stringify(sample))?.filename).toBe('di-framework-http-5.2.1.tgz');
  });

  it('accepts npm latest keyed-by-package-name output', () => {
    expect(parseNpmPackJson(JSON.stringify({ [sample.name]: sample }))).toEqual(sample);
  });

  it('skips non-pack values in a name-keyed map', () => {
    expect(parseNpmPackJson(JSON.stringify({ skip: {}, [sample.name]: sample }))).toEqual(sample);
    expect(parseNpmPackJson(JSON.stringify({ skip: [], [sample.name]: sample }))).toEqual(sample);
    expect(parseNpmPackJson(JSON.stringify({ '@di-framework/ai': { name: 'x' } }))).toBeUndefined();
  });

  it('skips leading npm notices before JSON', () => {
    const stdout = `npm notice\n${JSON.stringify(sample)}`;
    expect(parseNpmPackJson(stdout)?.filename).toBe('di-framework-http-5.2.1.tgz');
  });

  it('returns undefined for empty array or missing filename (CI bun/npm 11)', () => {
    expect(parseNpmPackJson('[]')).toBeUndefined();
    expect(parseNpmPackJson('{}')).toBeUndefined();
    expect(parseNpmPackJson('')).toBeUndefined();
    expect(parseNpmPackJson('{not-json')).toBeUndefined();
    expect(parseNpmPackJson('npm notice only')).toBeUndefined();
  });

  it('defaults missing pack fields when filename is present', () => {
    expect(parseNpmPackJson(JSON.stringify({ filename: 'pkg.tgz', files: 'nope' }))).toEqual({
      id: '',
      name: '',
      version: '',
      filename: 'pkg.tgz',
      size: 0,
      unpackedSize: 0,
      entryCount: 0,
      files: [],
    });
  });
});

describe('findLicenseIssues', () => {
  let root = '';

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  function workspace(): { root: string; pkgDir: string } {
    root = mkdtempSync(join(tmpdir(), 'di-license-check-'));
    const pkgDir = join(root, 'packages', 'pkg');
    mkdirSync(pkgDir, { recursive: true });
    for (const name of LICENSE_FILES) {
      writeFileSync(join(root, name), `${name} text\n`);
      writeFileSync(join(pkgDir, name), `${name} text\n`);
    }
    return { root, pkgDir };
  }

  it('passes when every licence text is packed and matches the root copy', () => {
    const ws = workspace();
    expect(findLicenseIssues(ws.pkgDir, ws.root, ['package.json', ...LICENSE_FILES])).toEqual([]);
  });

  it('reports licence texts missing from the tarball', () => {
    const ws = workspace();
    expect(findLicenseIssues(ws.pkgDir, ws.root, ['package.json', 'LICENSE'])).toEqual([
      'License file "LICENSE-MIT" is missing from packed tarball',
      'License file "LICENSE-APACHE" is missing from packed tarball',
    ]);
  });

  it('reports a package copy that is absent or has drifted from the root', () => {
    const ws = workspace();
    rmSync(join(ws.pkgDir, 'LICENSE-MIT'));
    writeFileSync(join(ws.pkgDir, 'LICENSE-APACHE'), 'edited\n');
    expect(findLicenseIssues(ws.pkgDir, ws.root, LICENSE_FILES)).toEqual([
      'License file "LICENSE-MIT" is missing from the package directory',
      'License file "LICENSE-APACHE" differs from the workspace root copy',
    ]);
  });

  it('every published package commits copies identical to the root and lists them in files', async () => {
    const repoRoot = join(import.meta.dir, '..');
    const packages = getWorkspacePackages(join(repoRoot, 'packages'));
    expect(packages.length).toBeGreaterThan(0);
    for (const pkg of packages) {
      const pkgDir = join(repoRoot, pkg.relPath);
      const manifest = (await Bun.file(join(pkgDir, 'package.json')).json()) as {
        files?: string[];
      };
      const files = manifest.files ?? [];
      const listed = files.includes('LICENSE*') || LICENSE_FILES.every((n) => files.includes(n));
      expect({ pkg: pkg.name, listed }).toEqual({ pkg: pkg.name, listed: true });
      expect({ pkg: pkg.name, issues: findLicenseIssues(pkgDir, repoRoot, LICENSE_FILES) }).toEqual(
        {
          pkg: pkg.name,
          issues: [],
        },
      );
    }
  });
});

#!/usr/bin/env node
/**
 * Blocks installation of any npm package published less than 2 days ago.
 * Runs automatically via the "preinstall" lifecycle hook.
 * Uses only Node.js built-ins — no npm packages required.
 */
'use strict';

const https = require('https');
const fs    = require('fs');
const path  = require('path');

const MIN_AGE_MS = 2 * 24 * 60 * 60 * 1000; // 48 hours in ms
const ROOT       = path.resolve(__dirname, '..');

// ─── Registry fetch ────────────────────────────────────────────────────────────

function fetchRegistry(packageName) {
  const encoded = packageName.startsWith('@')
    ? packageName.replace('/', '%2F')
    : packageName;
  const url = `https://registry.npmjs.org/${encoded}`;

  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'aum-oxide-web/preinstall-age-check',
      },
    }, res => {
      if (res.statusCode === 404) {
        return reject(new Error(`Package not found on registry: ${packageName}`));
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`Registry returned HTTP ${res.statusCode} for ${packageName}`));
      }
      let body = '';
      res.on('data', chunk => (body += chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`Invalid JSON from registry for ${packageName}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error(`Registry request timed out for ${packageName}`));
    });
  });
}

// ─── Version resolution ────────────────────────────────────────────────────────

// Strip semver operators to extract a bare version string.
function bareVersion(spec) {
  return spec.replace(/^[~^>=< ]+/, '').split(/\s/)[0].trim();
}

// An exact version has no operators and looks like x.y.z (or x.y.z-pre).
function isExactPin(spec) {
  return /^\d+\.\d+/.test(spec.trim());
}

// ─── Per-package check ─────────────────────────────────────────────────────────

async function checkPackage(name, spec) {
  const info    = await fetchRegistry(name);
  const times   = info.time || {};
  const distTags = info['dist-tags'] || {};

  // Prefer the pinned version; fall back to whatever `latest` resolves to.
  const version = isExactPin(spec) ? bareVersion(spec) : distTags.latest;

  if (!version) {
    throw new Error(`Cannot resolve version for ${name}@${spec}`);
  }

  const publishedAt = times[version];
  if (!publishedAt) {
    throw new Error(`No publish timestamp found for ${name}@${version}`);
  }

  const ageMs = Date.now() - new Date(publishedAt).getTime();
  return { name, version, ageMs, publishedAt };
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  const allDeps = Object.assign(
    {},
    pkgJson.dependencies         || {},
    pkgJson.devDependencies      || {},
    pkgJson.optionalDependencies || {},
    pkgJson.peerDependencies     || {}
  );

  const entries = Object.entries(allDeps);
  if (entries.length === 0) {
    console.log('No dependencies declared — nothing to check.');
    return;
  }

  console.log(`\nPackage age policy: no module may be less than 2 days old.`);
  console.log(`Checking ${entries.length} package(s) against the npm registry…\n`);

  const results = await Promise.allSettled(
    entries.map(([name, spec]) => checkPackage(name, spec))
  );

  const violations = [];
  const warnings   = [];
  let   passed     = 0;

  results.forEach((result, i) => {
    const [name, spec] = entries[i];

    if (result.status === 'rejected') {
      warnings.push(`  ⚠  ${name}@${spec}: ${result.reason.message}`);
      return;
    }

    const { version, ageMs, publishedAt } = result.value;
    const ageDays  = (ageMs / 86400000).toFixed(1);
    const pubDate  = new Date(publishedAt).toISOString().slice(0, 10);

    if (ageMs < MIN_AGE_MS) {
      const ageHours = Math.round(ageMs / 3600000);
      violations.push({ name, version, ageHours });
      console.error(`  ✗  ${name}@${version}  published ${pubDate}  (only ${ageHours}h old)`);
    } else {
      console.log(`  ✓  ${name}@${version}  published ${pubDate}  (${ageDays} days old)`);
      passed++;
    }
  });

  if (warnings.length > 0) {
    console.warn('\nWarnings (could not verify):');
    warnings.forEach(w => console.warn(w));
  }

  if (violations.length > 0) {
    console.error(`\n✗ Installation blocked — ${violations.length} package(s) violate the 2-day age policy:`);
    violations.forEach(v =>
      console.error(`    ${v.name}@${v.version} is only ${v.ageHours}h old (need ≥ 48h)`)
    );
    console.error('\nFix: pin to an older version or wait until the package is at least 48 hours old.\n');
    process.exit(1);
  }

  console.log(`\n✓ All ${passed} package(s) pass the age policy.\n`);
}

main().catch(err => {
  console.error(`\nAge check failed unexpectedly: ${err.message}`);
  console.error('If the registry is unreachable, check your network connection.\n');
  process.exit(1);
});

import test from 'node:test'
import assert from 'node:assert/strict'

import { bumpPatchVersion, isVersionOnlyPackageDiff } from '../scripts/sync-upstream.mjs'

test('bumpPatchVersion increments semver patch cleanly', () => {
  assert.equal(bumpPatchVersion('0.3.1'), '0.3.2')
  assert.equal(bumpPatchVersion('1.2.9'), '1.2.10')
  assert.throws(() => bumpPatchVersion('0.3.1-beta.1'), /Unsupported semver/)
  assert.throws(() => bumpPatchVersion(''), /Unsupported semver/)
})

test('isVersionOnlyPackageDiff detects version-only vs structural changes', () => {
  const base = JSON.stringify({
    name: '@solary/magpie-mistral-pool',
    version: '0.1.4',
    scripts: { test: 'node --test' },
  })
  const versionOnly = JSON.stringify({
    name: '@solary/magpie-mistral-pool',
    version: '0.1.5',
    scripts: { test: 'node --test' },
  })
  const withNewDep = JSON.stringify({
    name: '@solary/magpie-mistral-pool',
    version: '0.1.5',
    dependencies: { foo: '^1.0.0' },
    scripts: { test: 'node --test' },
  })
  assert.equal(isVersionOnlyPackageDiff(base, versionOnly), true)
  assert.equal(isVersionOnlyPackageDiff(base, withNewDep), false)
  assert.equal(isVersionOnlyPackageDiff('not json', versionOnly), false)
})

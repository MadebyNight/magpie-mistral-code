#!/usr/bin/env node
// Automated 3-way merge sync against zhuangzm/magpie-mistral-pool.
// Designed to run both locally (`node scripts/sync-upstream.mjs --dry-run`)
// and in `.github/workflows/sync-upstream.yml`.

import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_UPSTREAM_URL = 'https://github.com/zhuangzm/magpie-mistral-pool.git'
const DEFAULT_UPSTREAM_BRANCH = 'main'

export function bumpPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim())
  if (!match) {
    throw new Error(`Unsupported semver version for patch bump: ${JSON.stringify(version)}`)
  }
  const [, major, minor, patch] = match
  return `${major}.${minor}.${Number(patch) + 1}`
}

function stableEqual(left, right) {
  if (Object.is(left, right)) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, idx) => stableEqual(item, right[idx]))
  }
  if (typeof left === 'object') {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => Object.hasOwn(right, key) && stableEqual(left[key], right[key]))
  }
  return false
}

export function isVersionOnlyPackageDiff(baseJsonText, upstreamJsonText) {
  try {
    const base = JSON.parse(baseJsonText)
    const upstream = JSON.parse(upstreamJsonText)
    if (!base || !upstream || typeof base !== 'object' || typeof upstream !== 'object') return false
    delete base.version
    delete upstream.version
    return stableEqual(base, upstream)
  } catch {
    return false
  }
}

function run(cmd, args, { allowFail = false } = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' })
  if (res.error && !allowFail) throw res.error
  if (res.status !== 0 && !allowFail) {
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}${out ? `\n${out}` : ''}`)
  }
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function writeOutput(entries) {
  const outputPath = process.env.GITHUB_OUTPUT
  const lines = []
  for (const [key, rawValue] of Object.entries(entries)) {
    const value = String(rawValue ?? '')
    if (outputPath) {
      if (value.includes('\n') || value.includes('\r')) {
        const delimiter = `__SYNC_EOF_${Date.now()}_${Math.random().toString(16).slice(2)}__`
        lines.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`)
      } else {
        lines.push(`${key}=${value}\n`)
      }
    }
    console.log(`[sync-upstream] ${key}=${value.includes('\n') ? `\n${value}` : value}`)
  }
  if (outputPath && lines.length > 0) {
    appendFileSync(outputPath, lines.join(''), 'utf8')
  }
}

function abortMerge() {
  const aborted = run('git', ['merge', '--abort'], { allowFail: true })
  if (aborted.status !== 0) {
    run('git', ['reset', '--hard', 'HEAD'], { allowFail: true })
  }
}

function main() {
  const upstreamUrl = (process.env.UPSTREAM_URL || DEFAULT_UPSTREAM_URL).trim()
  const upstreamBranch = (process.env.UPSTREAM_BRANCH || DEFAULT_UPSTREAM_BRANCH).trim()
  const dryRun = process.argv.includes('--dry-run')

  run('git', ['fetch', '--no-tags', upstreamUrl, `refs/heads/${upstreamBranch}`])
  const upstreamSha = run('git', ['rev-parse', 'FETCH_HEAD']).stdout.trim()
  const shortSha = upstreamSha.slice(0, 7)

  const ancestor = run('git', ['merge-base', '--is-ancestor', upstreamSha, 'HEAD'], { allowFail: true })
  if (ancestor.status === 0) {
    writeOutput({ status: 'up-to-date', upstream_sha: shortSha })
    return
  }

  const mergeBase = run('git', ['merge-base', 'HEAD', upstreamSha]).stdout.trim()
  const upstreamCommits = run('git', ['log', '--oneline', `${mergeBase}..${upstreamSha}`]).stdout.trim()
  const upstreamFiles = run('git', ['diff', '--name-only', `${mergeBase}..${upstreamSha}`])
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const workflowFiles = upstreamFiles.filter((file) => file.startsWith('.github/workflows/'))
  if (workflowFiles.length > 0) {
    writeOutput({
      status: 'workflow-change',
      upstream_sha: shortSha,
      upstream_commits: upstreamCommits,
      changed_files: workflowFiles.join(', '),
    })
    return
  }

  const mergeRes = run('git', ['merge', '--no-commit', '--no-ff', upstreamSha], { allowFail: true })
  const unmerged = run('git', ['diff', '--name-only', '--diff-filter=U'])
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const allowedPackageConflicts = new Set(['package.json', 'package-lock.json'])
  const nonPackageConflicts = unmerged.filter((file) => !allowedPackageConflicts.has(file))
  if (nonPackageConflicts.length > 0 || (mergeRes.status !== 0 && unmerged.length === 0)) {
    abortMerge()
    writeOutput({
      status: 'conflict',
      upstream_sha: shortSha,
      upstream_commits: upstreamCommits,
      conflict_files: nonPackageConflicts.length > 0
        ? nonPackageConflicts.join(', ')
        : ([mergeRes.stdout, mergeRes.stderr].filter(Boolean).join('\n').trim() || 'merge failed'),
    })
    return
  }

  if (upstreamFiles.includes('package.json')) {
    const basePkg = run('git', ['show', `${mergeBase}:package.json`]).stdout
    const upstreamPkg = run('git', ['show', `${upstreamSha}:package.json`]).stdout
    if (!isVersionOnlyPackageDiff(basePkg, upstreamPkg)) {
      abortMerge()
      writeOutput({
        status: 'conflict',
        upstream_sha: shortSha,
        upstream_commits: upstreamCommits,
        conflict_files: 'package.json (non-version metadata/dependency change)',
      })
      return
    }
  }

  run('git', ['checkout', '--ours', '--', 'package.json', 'package-lock.json'], { allowFail: true })
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const newVersion = bumpPatchVersion(pkg.version)
  pkg.version = newVersion
  writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  lock.version = newVersion
  if (lock.packages && lock.packages['']) lock.packages[''].version = newVersion
  writeFileSync('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`, 'utf8')

  run('git', ['add', 'package.json', 'package-lock.json'])

  const testRes = run('node', ['--test'], { allowFail: true })
  if (testRes.status !== 0) {
    const log = [testRes.stdout, testRes.stderr].filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-60).join('\n')
    abortMerge()
    writeOutput({
      status: 'test-failed',
      upstream_sha: shortSha,
      upstream_commits: upstreamCommits,
      failure_log: log || 'node --test failed',
    })
    return
  }

  const packRes = run('npm', ['pack', '--dry-run'], { allowFail: true })
  if (packRes.status !== 0) {
    const log = [packRes.stdout, packRes.stderr].filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-60).join('\n')
    abortMerge()
    writeOutput({
      status: 'test-failed',
      upstream_sha: shortSha,
      upstream_commits: upstreamCommits,
      failure_log: log || 'npm pack --dry-run failed',
    })
    return
  }

  if (dryRun) {
    abortMerge()
    writeOutput({
      status: 'dry-run-ok',
      new_version: newVersion,
      upstream_sha: shortSha,
      upstream_commits: upstreamCommits,
    })
    return
  }

  run('git', [
    'commit',
    '-m',
    `chore(sync): merge upstream zhuangzm/magpie-mistral-pool (${shortSha}) and bump to v${newVersion}`,
  ])

  const tagName = `v${newVersion}`
  const existingTag = run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tagName}`], { allowFail: true })
  if (existingTag.status !== 0) {
    run('git', ['tag', '-a', tagName, '-m', `${tagName}: sync upstream zhuangzm/magpie-mistral-pool (${shortSha})`])
  }

  writeOutput({
    status: 'synced',
    new_version: newVersion,
    upstream_sha: shortSha,
    upstream_commits: upstreamCommits,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

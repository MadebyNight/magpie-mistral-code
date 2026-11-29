import test from 'node:test'
import assert from 'node:assert/strict'

import {
  budgetToWindows,
  fetchBilling,
  hasRemainingQuota,
  isPoolExhausted,
  poolForKeyType,
  resetSpan,
  selectAutoCountingPool,
  usageFromBilling,
} from '../src/billing.mjs'

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

const RESET = new Date(Date.now() + 5 * 86_400_000).toISOString()

test('both pools become windows, the non-counting one aside', () => {
  const windows = budgetToWindows(
    {
      vibe_budget: { usage_percentage: 42.5, initial_budget: 300, reset_at: RESET, payg_enabled: true },
      api_budget: { usage_percentage: 100, initial_budget: 30, reset_at: RESET },
    },
    'vibe_budget',
  )
  assert.equal(windows.length, 2)
  assert.equal(windows[0].name, 'Monthly Vibe')
  assert.equal(windows[0].used, 42.5)
  assert.equal(windows[0].limit, 300)
  assert.equal(windows[0].amount, 127.5)
  assert.equal(windows[0].unit, 'USD')
  assert.equal(windows[0].display, '$127.50 / $300.00')
  assert.equal(windows[0].aside, undefined)
  assert.equal(windows[0].payg_enabled, true)
  assert.equal(windows[0].resetsAt, Date.parse(RESET))
  assert.ok(windows[0].span > 4 * 86_400)

  assert.equal(windows[1].name, 'Platform API credits')
  assert.equal(windows[1].amount, 30)
  assert.equal(windows[1].aside, true)
})

test('the counting pool flips with the key type', () => {
  assert.equal(poolForKeyType('vibe'), 'vibe_budget')
  assert.equal(poolForKeyType('unknown'), 'vibe_budget')
  assert.equal(poolForKeyType('api'), 'api_budget')

  const budget = {
    vibe_budget: { usage_percentage: 10, initial_budget: 300 },
    api_budget: { usage_percentage: 10, initial_budget: 30 },
  }
  assert.equal(budgetToWindows(budget, 'api_budget')[0].aside, true)
  assert.equal(budgetToWindows(budget, 'all')[0].aside, undefined)
})

test('a missing initial_budget still reports the percentage', () => {
  const [window] = budgetToWindows({ vibe_budget: { usage_percentage: 12.5 } }, 'vibe_budget')
  assert.equal(window.used, 12.5)
  assert.equal(window.limit, 0)
  assert.equal(window.amount, 0)
  assert.equal(window.span, 30 * 86_400)
  assert.equal(window.resetsAt, undefined)
})

test('a 403 on /budget degrades to the plan instead of throwing', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/billing/subscription')) {
      return json({ plan_name: 'Vibe Pro', vibe_payg_enabled: true })
    }
    return json({ detail: 'forbidden' }, 403)
  }
  const billing = await fetchBilling('k', { fetch: fetchImpl })
  assert.equal(billing.subscription.plan_name, 'Vibe Pro')
  assert.equal(billing.subscriptionStatus, 200)
  assert.equal(billing.budget, null)
  assert.equal(billing.budgetStatus, 403)

  const usage = usageFromBilling(billing, { keyType: 'vibe' })
  assert.equal(usage.plan, 'Vibe Pro')
  assert.deepEqual(usage.windows, [])
  assert.equal(usage.payg, true)
})

test('usageFromBilling falls back to the whoami plan name', () => {
  const usage = usageFromBilling(
    { subscription: null, budget: { api_budget: { usage_percentage: 1, initial_budget: 30 } } },
    { keyType: 'api', planName: 'Vibe Max' },
  )
  assert.equal(usage.plan, 'Vibe Max')
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].aside, undefined)
})

test('resetSpan parses ISO dates and rejects nonsense', () => {
  assert.ok(resetSpan(RESET) > 4 * 86_400)
  assert.equal(resetSpan('not a date'), undefined)
  assert.equal(resetSpan(new Date(Date.now() - 1_000).toISOString()), undefined)
  assert.equal(resetSpan(undefined), undefined)
})

test('usageFromBilling reports 401 expiry and unreachable endpoints', () => {
  const expired = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 401, budgetStatus: 401 },
    { keyType: 'unknown' },
  )
  assert.deepEqual(expired.windows, [])
  assert.equal(expired.signIn, 'expired')
  assert.match(expired.error, /401/)

  const offline = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 0, budgetStatus: 0 },
    { keyType: 'unknown' },
  )
  assert.deepEqual(offline.windows, [])
  assert.equal(offline.signIn, undefined)
  assert.match(offline.error, /unreachable/)

  const mixed = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 0, budgetStatus: 502 },
    { keyType: 'unknown' },
  )
  assert.deepEqual(mixed.windows, [])
  assert.match(mixed.error, /subscription=0, budget=502/)
})

test('selectAutoCountingPool covers all Plan+Credits combinations', () => {
  const mk = (vibePct, apiPct, { apiLimit = 30, vibePayg = false, subPayg = false } = {}) => ({
    subscription: { plan_name: 'Vibe Pro', vibe_payg_enabled: subPayg },
    budget: {
      vibe_budget: { usage_percentage: vibePct, initial_budget: 300, payg_enabled: vibePayg },
      api_budget: { usage_percentage: apiPct, initial_budget: apiLimit },
    },
  })

  // 1. Plan < 100% + Credit < 100% -> vibe_budget
  assert.equal(selectAutoCountingPool(mk(40, 20), { keyType: 'vibe' }, { acpAvailable: true }), 'vibe_budget')
  // 2. Plan < 100% + Credit 100% -> vibe_budget (Plan still usable via ACP!)
  assert.equal(selectAutoCountingPool(mk(40, 100), { keyType: 'vibe' }, { acpAvailable: true }), 'vibe_budget')
  // 3. Plan 100% (non-PAYG) + Credit < 100% -> api_budget
  assert.equal(selectAutoCountingPool(mk(100, 10), { keyType: 'vibe' }, { acpAvailable: true }), 'api_budget')
  // 4. Plan 100% (PAYG enabled) + Credit < 100% -> vibe_budget
  assert.equal(selectAutoCountingPool(mk(100, 10, { subPayg: true }), { keyType: 'vibe' }, { acpAvailable: true }), 'vibe_budget')
  assert.equal(selectAutoCountingPool(mk(100, 10, { vibePayg: true }), { keyType: 'vibe' }, { acpAvailable: true }), 'vibe_budget')
  // 5. Plan 100% + Credit 0 limit (Free account) or Credit 100% -> vibe_budget
  assert.equal(selectAutoCountingPool(mk(100, 0, { apiLimit: 0 }), { keyType: 'vibe' }, { acpAvailable: true }), 'vibe_budget')
  assert.equal(selectAutoCountingPool(mk(100, 100), { keyType: 'vibe' }, { acpAvailable: true }), 'vibe_budget')
  // 6. acpAvailable: false or keyType: 'api' -> api_budget
  assert.equal(selectAutoCountingPool(mk(40, 20), { keyType: 'vibe' }, { acpAvailable: false }), 'api_budget')
  assert.equal(selectAutoCountingPool(mk(40, 20), { keyType: 'api' }, { acpAvailable: true }), 'api_budget')

  assert.equal(isPoolExhausted({ usage_percentage: 100 }, false), true)
  assert.equal(isPoolExhausted({ usage_percentage: 100 }, true), false)
  assert.equal(hasRemainingQuota({ usage_percentage: 50, initial_budget: 30 }), true)
  assert.equal(hasRemainingQuota({ usage_percentage: 0, initial_budget: 0 }), false)

  const flipped = usageFromBilling(mk(100, 10), { keyType: 'vibe' }, { counting: 'api_budget' })
  assert.equal(flipped.windows[0].name, 'Monthly Vibe')
  assert.equal(flipped.windows[0].aside, true)
  assert.equal(flipped.windows[1].name, 'Platform API credits')
  assert.equal(flipped.windows[1].aside, undefined)
})

test('fetchBilling and usageFromBilling surface 402 subscription detail clearly', async () => {
  const billing = await fetchBilling('k', {
    fetch: async () => json({ detail: 'Check your subscription on https://admin.mistral.ai/subscription' }, 402),
  })
  assert.equal(billing.subscriptionStatus, 402)
  assert.equal(billing.budgetStatus, 402)
  assert.equal(billing.subscriptionDetail, 'Check your subscription on https://admin.mistral.ai/subscription')

  const usage = usageFromBilling(billing, { keyType: 'unknown' })
  assert.deepEqual(usage.windows, [])
  assert.equal(usage.signIn, undefined)
  assert.equal(
    usage.error,
    'Mistral subscription inactive (402): Check your subscription on https://admin.mistral.ai/subscription',
  )

  const noDetail = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 402, budgetStatus: 402 },
    { keyType: 'unknown' },
  )
  assert.equal(noDetail.error, 'Mistral subscription inactive (402); check https://admin.mistral.ai/subscription')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import plugin, { server, _internal } from '../index.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const fakeAcp = join(here, '..', 'fixtures', 'fake-vibe-acp.mjs')
const emptyHome = join(tmpdir(), 'magpie-plugin-test-empty-home')

const KEY = 'vibe-key-1'
const RESET = new Date(Date.now() + 5 * 86_400_000).toISOString()

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function mockServer(state = {}) {
  const requests = []
  const fetchImpl = async (input, init = {}) => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    const url = new URL(request ? request.url : String(input))
    const headers = new Headers(init.headers ?? request?.headers)
    requests.push({
      url: url.href,
      path: url.pathname,
      method: init.method ?? request?.method ?? 'GET',
      headers,
      body: init.body,
    })

    if (url.pathname === '/api/vibe/whoami') {
      return json({
        plan_name: state.planName ?? 'Vibe Pro',
        plan_type: state.planType ?? 'CHAT',
        has_paid_vibe_entitlement: true,
        customer_id: 'cust-1',
      })
    }
    if (url.pathname === '/api/vibe/sign-in') {
      return json({
        process_id: 'p1',
        sign_in_url: 'https://console.test/login?p=1',
        poll_url: 'http://mock.local/api/vibe/sign-in/p1/poll',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
    }
    if (url.pathname === '/api/vibe/sign-in/p1/poll') {
      state.polls = (state.polls ?? 0) + 1
      return state.polls < 2
        ? json({ status: 'pending' })
        : json({ status: 'completed', exchange_token: 'et-1' })
    }
    if (url.pathname === '/api/vibe/sign-in/p1/exchange') {
      return json({ api_key: KEY })
    }
    if (url.pathname === '/v1/model-catalog') {
      return json({
        models: state.catalog ?? [
          { id: 'deepseek-v4-1-flash-1017', label: 'DeepSeek V4.1 Flash', max_context_length: 1_048_576 },
          { id: 'codestral-latest', label: 'Codestral' },
        ],
      })
    }
    if (url.pathname === '/v1/models') return json({ data: [] })
    if (url.pathname === '/v1/billing/subscription') {
      return json({ plan_name: 'Vibe Pro', vibe_payg_enabled: true })
    }
    if (url.pathname === '/v1/billing/budget') {
      return json({
        vibe_budget: { usage_percentage: 42.5, initial_budget: 300, reset_at: RESET, payg_enabled: true },
        api_budget: { usage_percentage: 1.27, initial_budget: 30, reset_at: RESET },
      })
    }
    if (url.pathname === '/v1/chat/completions') {
      return json({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    return json({ error: `unexpected ${url.pathname}` }, 404)
  }
  return Object.assign(state, { fetchImpl, requests })
}

const optionsFor = (state, extra = {}) => ({
  baseUrl: 'http://mock.local/v1',
  consoleBase: 'http://mock.local',
  fetch: state.fetchImpl,
  pollEveryMs: 5,
  ...extra,
})

test('the default export and config declare mistral-vibe, not mistral', async () => {
  assert.equal(plugin.id, 'mistral-vibe')
  assert.equal(typeof plugin.server, 'function')

  const state = mockServer()
  const hooks = await server({}, optionsFor(state))
  const cfg = { provider: {} }
  await hooks.config(cfg)
  const provider = cfg.provider['mistral-vibe']
  assert.equal(provider.name, 'Mistral Vibe (Auto)')
  assert.equal(provider.npm, '@ai-sdk/openai-compatible')
  assert.equal(provider.api, 'http://mock.local/v1')
  assert.ok(provider.models['mistral-medium-latest'])
  assert.equal(cfg.provider.mistral, undefined)

  const directHooks = await server({}, optionsFor(state, { engine: 'direct' }))
  const directCfg = { provider: {} }
  await directHooks.config(directCfg)
  assert.equal(directCfg.provider['mistral-vibe'].name, 'Mistral Vibe')
})

test('chat.headers writes affinity only for this provider and only with a session', async () => {
  const hooks = await server({}, {})
  const output = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe' }, sessionID: 's-1' }, output)
  assert.deepEqual(output.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const pluginOutput = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe-plugin' }, sessionID: 's-1' }, pluginOutput)
  assert.deepEqual(pluginOutput.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const other = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral' }, sessionID: 's-1' }, other)
  assert.deepEqual(other.headers, {})

  const noSession = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe' } }, noSession)
  assert.deepEqual(noSession.headers, {})
})

test('options.providerId derives a second provider id for a side-by-side entry', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct', providerId: 'mistral-vibe-api' }))
  const cfg = { provider: {} }
  await hooks.config(cfg)
  const provider = cfg.provider['mistral-vibe-api']
  assert.equal(provider.name, 'Mistral Vibe (API)')
  assert.equal(provider.npm, '@ai-sdk/openai-compatible')
  assert.equal(provider.api, 'http://mock.local/v1')
  assert.ok(provider.models['mistral-medium-latest'])
  assert.equal(cfg.provider['mistral-vibe'], undefined)
  assert.equal(cfg.provider.mistral, undefined)

  assert.equal(hooks.provider.id, 'mistral-vibe-api')
  assert.equal(hooks.auth.provider, 'mistral-vibe-api')

  const own = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe-api' }, sessionID: 's-1' }, own)
  assert.deepEqual(own.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const ownPlugin = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe-api-plugin' }, sessionID: 's-1' }, ownPlugin)
  assert.deepEqual(ownPlugin.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const legacy = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe' }, sessionID: 's-1' }, legacy)
  assert.deepEqual(legacy.headers, {})

  const builtin = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral' }, sessionID: 's-1' }, builtin)
  assert.deepEqual(builtin.headers, {})
})

test('a blank options.providerId still declares mistral-vibe', async () => {
  const hooks = await server({}, { providerId: '   ' })
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe'].name, 'Mistral Vibe (Auto)')
  assert.equal(cfg.provider['mistral-vibe-api'], undefined)
  assert.equal(hooks.provider.id, 'mistral-vibe')
  assert.equal(hooks.auth.provider, 'mistral-vibe')
})

test('provider.models keeps a Vibe key on the Vibe surface', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state))
  const models = await hooks.provider.models({ models: {} }, { auth: { type: 'api', key: KEY } })
  assert.ok(models['deepseek-v4-1-flash-1017'])
  assert.equal(models['codestral-latest'], undefined)
  assert.ok(models['mistral-vibe-cli-latest'])
  assert.equal(state.requests.filter((request) => request.path === '/api/vibe/whoami').length, 1)
  const whoami = state.requests.find((request) => request.path === '/api/vibe/whoami')
  assert.equal(whoami.headers.get('authorization'), `Bearer ${KEY}`)
})

test('provider.models lets an API key through only when includeApiSurface is on', async () => {
  const state = mockServer({ planType: 'API' })
  const hooks = await server({}, optionsFor(state, { includeApiSurface: true }))
  const models = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.deepEqual(Object.keys(models).sort(), ['codestral-latest', 'deepseek-v4-1-flash-1017'])
})

test('provider.models falls back to the provider list without a sign-in', async () => {
  const hooks = await server({}, {})
  const fallback = { models: { 'x-model': { name: 'X' } } }
  assert.deepEqual(await hooks.provider.models(fallback, { auth: null }), fallback.models)
})

test('auth.usage shows both pools with the other one aside', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { vibeAcpAvailable: true }))
  const usage = await hooks.auth.usage(async () => ({ type: 'api', key: KEY }))
  assert.equal(usage.plan, 'Vibe Pro')
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].name, 'Monthly Vibe')
  assert.equal(usage.windows[0].used, 42.5)
  assert.equal(usage.windows[0].aside, undefined)
  assert.equal(usage.windows[1].name, 'Platform API credits')
  assert.equal(usage.windows[1].aside, true)
  assert.equal(usage.payg, true)
})

test('auth.usage without a sign-in says so and does not throw', async () => {
  const hooks = await server({}, {})
  const usage = await hooks.auth.usage(async () => null)
  assert.deepEqual(usage.windows, [])
  assert.equal(typeof usage.error, 'string')
})

test('the loader signs, cleans headers and moves thinking', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct' }))
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  assert.equal(loader.baseURL, 'http://mock.local/v1')
  assert.equal(loader.apiKey, KEY)

  const body = JSON.stringify({
    model: 'deepseek-v4-1-flash-1017',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Let me check.', reasoning_content: 'thinking here' },
      { role: 'user', content: 'say ok' },
    ],
  })
  const response = await loader.fetch('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer stale',
      'user-agent': 'some-harness/1.0',
      'x-stainless-lang': 'js',
      'x-affinity': 's-1',
      'content-type': 'application/json',
      'content-length': '999',
    },
    body,
  })
  assert.equal(response.status, 200)

  const sent = state.requests.at(-1)
  assert.equal(sent.headers.get('authorization'), `Bearer ${KEY}`)
  assert.equal(sent.headers.get('user-agent'), null)
  assert.equal(sent.headers.get('x-stainless-lang'), null)
  assert.equal(sent.headers.get('x-affinity'), 's-1')
  assert.equal(sent.headers.get('content-length'), null)

  const parsed = JSON.parse(sent.body)
  assert.equal(parsed.messages[1].reasoning_content, undefined)
  assert.deepEqual(parsed.messages[1].content[0], {
    type: 'thinking',
    thinking: [{ type: 'text', text: 'thinking here' }],
  })
})

test('the loader reads a Request body and normalizes it too', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct' }))
  const loader = await hooks.auth.loader(async () => ({ key: KEY }))
  const body = JSON.stringify({
    model: 'deepseek-v4-1-flash-1017',
    messages: [{ role: 'assistant', content: 'hi', reasoning_content: 'why' }],
  })
  const request = new Request('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': 's-2' },
    body,
  })
  const response = await loader.fetch(request)
  assert.equal(response.status, 200)
  const sent = state.requests.at(-1)
  assert.equal(sent.headers.get('authorization'), `Bearer ${KEY}`)
  assert.equal(sent.headers.get('x-session-id'), 's-2')
  const parsed = JSON.parse(new TextDecoder().decode(sent.body))
  assert.deepEqual(parsed.messages[0].content[0], {
    type: 'thinking',
    thinking: [{ type: 'text', text: 'why' }],
  })
})

test('browser sign-in runs start, poll, exchange and whoami', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state))
  const oauth = hooks.auth.methods.find((method) => method.type === 'oauth')
  assert.ok(oauth)
  const started = await oauth.authorize()
  assert.equal(started.url, 'https://console.test/login?p=1')
  assert.equal(started.method, 'auto')
  const result = await started.callback()
  assert.equal(result.type, 'success')
  assert.equal(result.key, KEY)
  assert.equal(result.accountId, 'cust-1')
  assert.equal(result.metadata.plan, 'Vibe Pro')
  assert.equal(state.polls, 2)
  const exchange = state.requests.find((request) => request.path.endsWith('/exchange'))
  assert.equal(JSON.parse(exchange.body).exchange_token, 'et-1')
  assert.ok(JSON.parse(exchange.body).code_verifier)
})

test('the api method offers a pasted Vibe key', async () => {
  const hooks = await server({}, {})
  const api = hooks.auth.methods.find((method) => method.type === 'api')
  assert.ok(api)
  assert.equal(api.label, 'Vibe API key')
  assert.match(api.placeholder, /Vibe Code CLI/)
})

test('the ACP engine names the provider and keeps the same model surface', async () => {
  const hooks = await server({}, { engine: 'acp' })
  const cfg = {}
  await hooks.config(cfg)
  assert.match(cfg.provider['mistral-vibe'].name, /ACP/)
  assert.equal(cfg.provider['mistral-vibe'].npm, '@ai-sdk/openai-compatible')
  assert.ok(cfg.provider['mistral-vibe'].models['mistral-medium-latest'])
})

test('createAcpFetch routes chat to ACP, other URLs to the direct fetch, and keeps 402', async () => {
  const seen = []
  const bridge = {
    fetch: async (url) => {
      seen.push(url)
      return new Response('data: ok\n\n', { status: 200 })
    },
  }
  const fallback = async (url) => {
    seen.push(`fallback:${url}`)
    return new Response('fallback', { status: 200 })
  }
  const fetch = _internal.createAcpFetch({ bridge, fallback })
  const chat = await fetch('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(await chat.text(), 'data: ok\n\n')
  const models = await fetch('https://api.mistral.ai/v1/models', { method: 'GET' })
  assert.equal(await models.text(), 'fallback')

  const quota = _internal.createAcpFetch({
    bridge: {
      fetch: async () => {
        const error = new Error('API budget exhausted')
        error.status = 402
        error.code = 'QUOTA'
        throw error
      },
    },
    fallback,
  })
  const response = await quota('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(response.status, 402)
  assert.match(await response.text(), /API budget exhausted/)
  assert.ok(seen.includes('https://api.mistral.ai/v1/chat/completions'))
})

test('provider.models recovers quickly after a transient whoami failure', async () => {
  let whoamiCalls = 0
  const base = mockServer({ planType: 'API' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') {
      whoamiCalls += 1
      if (whoamiCalls === 1) throw new Error('proxy starting')
    }
    return base.fetchImpl(input, init)
  }
  const hooks = await server({}, { ...optionsFor(base, { includeApiSurface: true, whoamiRetryMs: 0 }), fetch: fetchImpl })
  const first = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(first['codestral-latest'], undefined)
  assert.equal(whoamiCalls, 1)

  const second = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(second['codestral-latest'])
  assert.equal(whoamiCalls, 2)
})

test('a second ACP entry with a custom providerId gets a distinct name', async () => {
  const hooks = await server({}, { engine: 'acp', providerId: 'mistral-vibe-acp-2' })
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe-acp-2'].name, 'Mistral Vibe (ACP · mistral-vibe-acp-2)')
})

test('rateLimitWaitMs handles retry-after 0, numeric seconds, HTTP-date, and exponential cap', () => {
  const { rateLimitWaitMs } = _internal
  const r = (val) => (val == null ? new Response('', { status: 429 }) : new Response('', { status: 429, headers: { 'retry-after': val } }))
  assert.equal(rateLimitWaitMs(r('0'), 0, 3_000), 6_000)
  assert.equal(rateLimitWaitMs(r('0'), 6_000, 3_000), 12_000)
  assert.equal(rateLimitWaitMs(r('0'), 24_000, 3_000), 30_000)
  assert.equal(rateLimitWaitMs(r('2'), 0, 3_000), 2_000)
  assert.equal(rateLimitWaitMs(r('120'), 0, 3_000), 30_000)
  const futureDate = new Date(Date.now() + 5_000).toUTCString()
  const wait = rateLimitWaitMs(r(futureDate), 0, 3_000)
  assert.ok(wait > 2_000)
  assert.ok(wait <= 6_000)
  assert.equal(rateLimitWaitMs(r(null), 0, 1_500), 3_000)
})

test('sign-in sends official UA, closes connections, logs events, and recovers from 429 while keeping direct chat honest', async () => {
  const seen = []
  const logs = []
  let pollHits = 0
  let exchangeHits = 0

  const fetchImpl = async (input, init = {}) => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    const url = new URL(request ? request.url : String(input))
    const headers = new Headers(init.headers ?? request?.headers)
    seen.push({
      path: url.pathname,
      ua: headers.get('user-agent'),
      accept: headers.get('accept'),
      conn: headers.get('connection'),
      keepalive: init.keepalive,
    })

    if (url.pathname === '/api/vibe/sign-in') {
      return json({
        process_id: 'p-429',
        sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=p-429',
        poll_url: 'http://mock.local/api/vibe/sign-in/p-429/poll',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
    }
    if (url.pathname === '/api/vibe/sign-in/p-429/poll') {
      pollHits += 1
      if (pollHits === 1) {
        return new Response(JSON.stringify({ message: 'Too many requests. Retry later.' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0', 'cf-ray': 'abc-HEL' },
        })
      }
      if (pollHits === 2) return json({ status: 'pending' })
      return json({ status: 'completed', exchange_token: 'et-429' })
    }
    if (url.pathname === '/api/vibe/sign-in/p-429/exchange') {
      exchangeHits += 1
      if (exchangeHits <= 2) {
        return new Response(JSON.stringify({ detail: 'rate limit' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0', 'cf-ray': 'def-HEL' },
        })
      }
      return json({ api_key: KEY })
    }
    if (url.pathname === '/api/vibe/whoami') {
      return json({ plan_name: 'Vibe Pro', plan_type: 'CHAT', has_paid_vibe_entitlement: true, customer_id: 'cust-429' })
    }
    if (url.pathname === '/v1/chat/completions') {
      return json({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    }
    return json({}, 404)
  }

  const hooks = await server(
    {
      client: {
        auth: { set: async () => {} },
        app: { log: async (opts) => logs.push(opts?.body?.message ?? '') },
      },
    },
    {
      baseUrl: 'http://mock.local/v1',
      consoleBase: 'http://mock.local',
      fetch: fetchImpl,
      pollEveryMs: 10,
      engine: 'direct',
    },
  )

  const oauth = hooks.auth.methods.find((method) => method.type === 'oauth')
  const authAc = new AbortController()
  const started = await oauth.authorize(undefined, { signal: authAc.signal })
  // simulate magpie cancelling authorize()'s 1-minute context immediately after authorize returns
  authAc.abort()
  const res = await started.callback(undefined, { signal: new AbortController().signal })
  assert.deepEqual(res, {
    type: 'success',
    key: KEY,
    metadata: { plan: 'Vibe Pro', vibeEntitlement: true },
    accountId: 'cust-429',
  })
  assert.equal(pollHits, 3)
  assert.equal(exchangeHits, 3)

  const signInCalls = seen.filter((req) => req.path.startsWith('/api/vibe/'))
  assert.ok(signInCalls.length >= 6)
  for (const req of signInCalls) {
    assert.equal(req.ua, _internal.DEFAULT_SIGN_IN_UA)
    assert.equal(req.accept, 'application/json')
    assert.equal(req.conn, 'close')
    assert.equal(req.keepalive, false)
  }
  assert.ok(logs.some((m) => m.includes('sign-in poll 429')))
  assert.ok(logs.some((m) => m.includes('sign-in exchange 429')))
  assert.ok(logs.some((m) => m.includes('sign-in succeeded')))

  // Direct chat completions stays honest (no spoofed User-Agent)
  const loader = await hooks.auth.loader(async () => ({ key: KEY }))
  const chatRes = await loader.fetch('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'harness/1.0' },
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(chatRes.status, 200)
  const chatReq = seen.find((req) => req.path === '/v1/chat/completions')
  assert.equal(chatReq.ua, null)

  // identifyKey (via auth.usage) also sends official UA + connection: close + keepalive: false
  await hooks.auth.usage(async () => ({ key: KEY }))
  const whoamiReq = seen.findLast((req) => req.path === '/api/vibe/whoami')
  assert.ok(whoamiReq)
  assert.equal(whoamiReq.ua, _internal.DEFAULT_SIGN_IN_UA)
  assert.equal(whoamiReq.conn, 'close')
  assert.equal(whoamiReq.keepalive, false)
})

test('startSignIn 429 logs cf-ray/retry-after and fails immediately without looping', async () => {
  let starts = 0
  const logs = []
  const hooks = await server(
    {},
    {
      consoleBase: 'http://mock.local',
      pollEveryMs: 5,
      log: (_level, msg) => logs.push(msg),
      fetch: async () => {
        starts += 1
        return new Response(JSON.stringify({ message: 'Too many requests. Retry later.' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'cf-ray': 'start-HEL', 'retry-after': '60' },
        })
      },
    },
  )
  const oauth = hooks.auth.methods.find((method) => method.type === 'oauth')
  await assert.rejects(
    oauth.authorize(),
    (error) => /429: Too many requests\. Retry later\./.test(error.message) && /switch proxy node/.test(error.message),
  )
  assert.equal(starts, 1)
  assert.ok(logs.some((m) => m.includes('sign-in start 429') && m.includes('cf-ray=start-HEL') && m.includes('retry-after=60')))
})

test('poll stops with clear error after repeated consecutive 429s', async () => {
  let pollHits = 0
  const hooks = await server(
    {},
    {
      consoleBase: 'http://mock.local',
      pollEveryMs: 5,
      fetch: async (input) => {
        const url = new URL(String(input))
        if (url.pathname === '/api/vibe/sign-in') {
          return json({
            process_id: 'p-limit',
            sign_in_url: 'https://console.mistral.ai/codestral/cli/authenticate?process_id=p-limit',
            poll_url: 'http://mock.local/api/vibe/sign-in/p-limit/poll',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          })
        }
        if (url.pathname.endsWith('/poll')) {
          pollHits += 1
          return new Response(JSON.stringify({ message: 'Too many requests. Retry later.' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '0' },
          })
        }
        return json({}, 404)
      },
    },
  )
  const oauth = hooks.auth.methods.find((method) => method.type === 'oauth')
  const started = await oauth.authorize()
  const res = await started.callback()
  assert.equal(pollHits, 6)
  assert.equal(res.type, 'failed')
  assert.match(res.error, /Sign-in poll rate-limited \(429/)
})

test('exchange reports 429 cleanly after max retries and fails immediately on 403 workspace error 9004', async () => {
  let attempts429 = 0
  const ctx429 = {
    consoleApi: 'http://mock.local/api',
    pollEveryMs: 5,
    fetch: async () => {
      attempts429 += 1
      return new Response(JSON.stringify({ detail: 'Too Many Requests' }), {
        status: 429,
        headers: { 'retry-after': '0' },
      })
    },
  }
  await assert.rejects(
    _internal.exchangeSignIn(ctx429, 'p-x', 'et-x', 'cv-x', undefined, Date.now() + 30_000),
    /Mistral sign-in exchange failed \(429: Too Many Requests\)/,
  )
  assert.equal(attempts429, 6)

  let attempts9004 = 0
  const ctx9004 = {
    consoleApi: 'http://mock.local/api',
    pollEveryMs: 5,
    fetch: async () => {
      attempts9004 += 1
      return json({ error_code: 9004, detail: 'forbidden' }, 403)
    },
  }
  await assert.rejects(
    _internal.exchangeSignIn(ctx9004, 'p-x', 'et-x', 'cv-x', undefined, Date.now() + 30_000),
    /not eligible for Mistral Vibe/,
  )
  assert.equal(attempts9004, 1)
})

test('abort signal interrupts exchange 429 backoff immediately', async () => {
  const ac = new AbortController()
  const ctx = {
    consoleApi: 'http://mock.local/api',
    pollEveryMs: 5_000,
    fetch: async () => new Response(JSON.stringify({ detail: 'slow down' }), {
      status: 429,
      headers: { 'retry-after': '30' },
    }),
  }
  setTimeout(() => ac.abort(new DOMException('Aborted', 'AbortError')), 30)
  const startedAt = Date.now()
  await assert.rejects(
    _internal.exchangeSignIn(ctx, 'p-a', 'et-a', 'cv-a', ac.signal, Date.now() + 60_000),
  )
  assert.ok(Date.now() - startedAt < 1_000)
})

test('auto engine prefers ACP ($300), falls back to direct ($30) on 402, cools down, and recovers after monthly reset', async () => {
  const state = mockServer()
  let directHits = 0
  let vibePct = 40
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/v1/billing/subscription') {
      return json({ plan_name: 'Vibe Pro', vibe_payg_enabled: false })
    }
    if (url.pathname === '/v1/billing/budget') {
      return json({
        vibe_budget: { usage_percentage: vibePct, initial_budget: 300, reset_at: RESET },
        api_budget: { usage_percentage: 5, initial_budget: 30, reset_at: RESET },
      })
    }
    if (url.pathname === '/v1/chat/completions') {
      directHits += 1
      return json({
        id: `direct-${directHits}`,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'from-direct' }, finish_reason: 'stop' }],
      })
    }
    return state.fetchImpl(input, init)
  }

  const hooks = await server({}, optionsFor({ ...state, fetchImpl }, {
    vibeAcpPath: process.execPath,
    vibeAcpArgs: [fakeAcp],
    sourceVibeHome: emptyHome,
    sessionsDir: join(tmpdir(), `magpie-auto-test-${Date.now()}`),
    acpFallbackCooldownMs: 60_000,
  }))
  try {
    const loader = await hooks.auth.loader(async () => ({ key: KEY }))

    // 1. Plan available -> served by ACP
    const first = await loader.fetch('http://mock.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-s1' },
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'hello-acp' }], stream: false }),
    })
    assert.equal(first.status, 200)
    const firstJson = await first.json()
    assert.match(firstJson.choices[0].message.content, /ok:turn=1/)
    assert.equal(directHits, 0)

    // 2. ACP returns 402 -> same request seamlessly falls back to direct ($30)
    const fallbackRes = await loader.fetch('http://mock.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-s1' },
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'TRIGGER_402' }], stream: false }),
    })
    assert.equal(fallbackRes.status, 200)
    assert.equal((await fallbackRes.json()).choices[0].message.content, 'from-direct')
    assert.equal(directHits, 1)

    // 3. During cooldown, even normal messages go straight to direct without touching ACP
    const cooledRes = await loader.fetch('http://mock.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-s1' },
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'after-402' }], stream: false }),
    })
    assert.equal(cooledRes.status, 200)
    assert.equal((await cooledRes.json()).choices[0].message.content, 'from-direct')
    assert.equal(directHits, 2)

    // 4. auth.usage reflects exhausted Plan -> api_budget leads
    vibePct = 100
    const exhaustedUsage = await hooks.auth.usage(async () => ({ key: KEY }))
    assert.equal(exhaustedUsage.windows[0].aside, true)
    assert.equal(exhaustedUsage.windows[1].aside, undefined)

    // 5. Monthly reset: auth.usage sees Plan < 100% -> clears cooldown and routes back to ACP
    vibePct = 0
    const resetUsage = await hooks.auth.usage(async () => ({ key: KEY }))
    assert.equal(resetUsage.windows[0].aside, undefined)
    assert.equal(resetUsage.windows[1].aside, true)

    const recovered = await loader.fetch('http://mock.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-s1' },
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'back-to-acp' }], stream: false }),
    })
    assert.equal(recovered.status, 200)
    assert.match((await recovered.json()).choices[0].message.content, /ok:turn=/)
    assert.equal(directHits, 2)
  } finally {
    await hooks.dispose()
  }
})

test('auto engine falls back to direct when vibe-acp is unavailable or ENOENT, and flips usage counting pool', async () => {
  const state = mockServer()
  let directHits = 0
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/v1/chat/completions') {
      directHits += 1
      return json({ choices: [{ message: { role: 'assistant', content: `direct-${directHits}` } }] })
    }
    return state.fetchImpl(input, init)
  }

  // Case A: vibeAcpAvailable: false -> skips ACP, usage counts api_budget
  const unavailableHooks = await server({}, optionsFor({ ...state, fetchImpl }, { vibeAcpAvailable: false }))
  const usage = await unavailableHooks.auth.usage(async () => ({ key: KEY }))
  assert.equal(usage.windows[0].aside, true)
  assert.equal(usage.windows[1].aside, undefined)
  const loaderA = await unavailableHooks.auth.loader(async () => ({ key: KEY }))
  const resA = await loaderA.fetch('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal((await resA.json()).choices[0].message.content, 'direct-1')
  await unavailableHooks.dispose()

  // Case B: ENOENT during spawn -> falls back seamlessly to direct
  const enoentHooks = await server({}, optionsFor({ ...state, fetchImpl }, {
    vibeAcpAvailable: true,
    vibeAcpPath: join(tmpdir(), `missing-vibe-acp-${Date.now()}`),
  }))
  try {
    const loaderB = await enoentHooks.auth.loader(async () => ({ key: KEY }))
    const resB = await loaderB.fetch('http://mock.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(resB.status, 200)
    assert.equal((await resB.json()).choices[0].message.content, 'direct-2')
  } finally {
    await enoentHooks.dispose()
  }
})

test('createAutoFetch skips ACP for API-surface models, buffers ReadableStream bodies, and never falls back on 429 or 499', async () => {
  const seen = []
  let acpResult = async () => new Response('acp-ok', { status: 200 })
  const fetchFn = _internal.createAutoFetch({
    bridgeFor: () => ({
      fetch: async (url, init) => {
        seen.push({ target: 'acp', url, body: init.body })
        return acpResult()
      },
    }),
    directFetch: async (url, init) => {
      const text = init.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : String(init.body)
      seen.push({ target: 'direct', url, body: text })
      return new Response(`direct:${text}`, { status: 200 })
    },
    shouldUseDirect: ({ model }) => (_internal.resolveEngine && /^codestral-/i.test(model) ? 'api-surface' : ''),
  })

  // API-surface model skips ACP
  const apiModelRes = await fetchFn('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'codestral-latest', messages: [] }),
  })
  assert.match(await apiModelRes.text(), /^direct:/)
  assert.equal(seen.at(-1).target, 'direct')

  // 429 must NOT fall back to direct
  acpResult = async () => {
    const err = new Error('rate limited')
    err.status = 429
    err.code = 'RATE_LIMIT'
    throw err
  }
  const res429 = await fetchFn('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [] }),
  })
  assert.equal(res429.status, 429)
  assert.equal(seen.filter((x) => x.target === 'direct').length, 1)

  // 499 / abort must NOT fall back to direct
  acpResult = async () => {
    const err = new Error('Request aborted')
    err.status = 499
    err.code = 'ABORTED'
    throw err
  }
  const res499 = await fetchFn('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [] }),
  })
  assert.equal(res499.status, 499)
  assert.equal(seen.filter((x) => x.target === 'direct').length, 1)

  // ReadableStream body is buffered once so 402 fallback gets the full payload
  acpResult = async () => {
    const err = new Error('quota exhausted')
    err.status = 402
    err.code = 'QUOTA'
    throw err
  }
  const payloadText = JSON.stringify({ model: 'deepseek-v4-1-flash-1017', messages: [{ role: 'user', content: 'streamed' }] })
  const streamBody = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(payloadText))
      ctrl.close()
    },
  })
  const streamFallback = await fetchFn('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    body: streamBody,
  })
  assert.equal(streamFallback.status, 200)
  assert.equal(await streamFallback.text(), `direct:${payloadText}`)
})

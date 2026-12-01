import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join } from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"

const SUBSCRIPTION_ERROR =
  "Error: Access denied due to invalid subscription key or wrong API endpoint. " +
  "Make sure to provide a valid key for an active subscription and use a correct regional API endpoint for your resource."
const TURN_LIMIT = "当前会话模型已回复 100 轮，达到上限"
const source = stripTypeScriptTypes(
  readFileSync(new URL("../plugins/auto-compact-turn-limit.ts", import.meta.url), "utf8"),
)
  .replace(/^import .*$/gm, "")
  .replace("export default {", "globalThis.plugin = {")

const plain = (value) => JSON.parse(JSON.stringify(value))

function load() {
  let now = 1_700_000_000_000
  let nextTimer = 0
  const timers = new Map()
  const sandbox = {
    appendFileSync() {},
    homedir: () => "/test",
    join,
    Response,
    Headers,
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [now]))
      }
      static now() {
        return now
      }
    },
    setTimeout(callback, delay) {
      const id = ++nextTimer
      timers.set(id, { callback, due: now + delay })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  }
  runInNewContext(source, sandbox)
  return {
    plugin: sandbox.plugin,
    async advance(ms) {
      now += ms
      for (const [id, timer] of timers) {
        if (timer.due > now) continue
        timers.delete(id)
        timer.callback()
      }
      await new Promise(setImmediate)
    },
  }
}

async function hooks() {
  const env = load()
  const registered = new Map()
  await env.plugin.setup({ session: { hook: async (name, handler) => registered.set(name, handler) } })
  return registered
}

async function desktop(options = {}) {
  const env = load()
  const history = options.history ?? [
    {
      info: { role: "user", agent: "build", model: { providerID: "relay", modelID: "gpt", variant: "high" } },
      parts: [{ type: "text", text: "Continue the task" }],
    },
  ]
  const calls = { prompts: [], summaries: [] }
  const client = {
    session: {
      get: options.get ?? (async () => ({ data: options.session ?? {} })),
      messages: async () => ({ data: history }),
      promptAsync: async (request) => calls.prompts.push(plain(request)),
      summarize: async (request) => calls.summaries.push(plain(request)),
    },
  }
  const handler = await env.plugin.server({ client })
  return {
    ...env,
    history,
    calls,
    emit: (type, properties = {}, sessionID = "session-1") =>
      handler.event({ event: { type, properties: { sessionID, ...properties } } }),
  }
}

test("V2 retries the full subscription error with capped exponential backoff", async () => {
  const retry = (await hooks()).get("retry")
  for (const [attempt, delay] of [[2, 1000], [3, 2000], [4, 4000], [7, 30_000], [20, 30_000]]) {
    const event = { sessionID: "session-1", attempt, error: { status: 401, message: SUBSCRIPTION_ERROR }, decision: { retry: false } }
    await retry(event)
    assert.deepEqual(plain(event.decision), { retry: true, delay })
  }
})

test("V2 matches the exact error case-insensitively, regardless of HTTP status", async () => {
  const retry = (await hooks()).get("retry")
  for (const status of [400, 401, 403, undefined]) {
    const event = { sessionID: "session-1", attempt: 2, error: { status, message: SUBSCRIPTION_ERROR.toUpperCase() }, decision: { retry: false } }
    await retry(event)
    assert.equal(event.decision.retry, true)
  }
})

test("V2 does not override unrelated authentication or turn-limit retry decisions", async () => {
  const retry = (await hooks()).get("retry")
  for (const message of ["Invalid API key", "Access denied", "invalid subscription key", TURN_LIMIT, undefined]) {
    for (const decision of [{ retry: false }, { retry: true, delay: 9876 }]) {
      const event = { attempt: 2, error: { status: 401, message }, decision }
      await retry(event)
      assert.equal(event.decision, decision)
    }
  }
})

test("V2 does not rewrite subscription errors as context overflow", async () => {
  const response = (await hooks()).get("http.response")
  for (const kind of ["primary", "compaction"]) {
    for (const status of [400, 401, 403]) {
      const original = new Response(JSON.stringify({ error: { message: SUBSCRIPTION_ERROR } }), { status })
      const event = { kind, response: original }
      await response(event)
      assert.equal(event.response, original)
      assert.match(await original.text(), /invalid subscription key/)
    }
  }
})

test("V2 still rewrites primary and compaction turn-limit failures", async () => {
  const response = (await hooks()).get("http.response")
  const body = JSON.stringify({ error: { code: "session_turn_limit_exceeded", message: TURN_LIMIT } })
  for (const kind of ["primary", "compaction"]) {
    const event = { sessionID: "session-1", kind, response: new Response(body, { status: 400, headers: { "content-length": "123", "content-encoding": "gzip" } }) }
    await response(event)
    assert.equal(event.response.status, kind === "primary" ? 400 : 413)
    assert.equal(event.response.headers.has("content-length"), false)
    assert.equal(event.response.headers.has("content-encoding"), false)
    if (kind === "primary") assert.equal((await event.response.json()).error.code, "context_length_exceeded")
    else assert.equal(await event.response.text(), body)
  }
})

test("V1 waits for idle, retries only once, and preserves agent/model/variant without compaction", async () => {
  const env = await desktop()
  await env.emit("session.error", { error: { data: { message: SUBSCRIPTION_ERROR } } })
  await env.advance(1000)
  assert.equal(env.calls.prompts.length, 0)
  await env.emit("session.idle")
  await env.emit("session.idle")
  await env.advance(999)
  assert.equal(env.calls.prompts.length, 0)
  await env.advance(1)
  assert.equal(env.calls.prompts.length, 1)
  assert.equal(env.calls.summaries.length, 0)
  const { body, path } = env.calls.prompts[0]
  assert.deepEqual(path, { id: "session-1" })
  assert.equal(body.agent, "build")
  assert.deepEqual(body.model, { providerID: "relay", modelID: "gpt" })
  assert.equal(body.variant, "high")
  assert.equal(body.parts[0].synthetic, true)
  assert.deepEqual(body.parts[0].metadata, { subscription_retry: true })
})

test("V1 cancels a pending retry when the user takes over", async () => {
  const env = await desktop()
  await env.emit("session.error", { error: SUBSCRIPTION_ERROR })
  await env.emit("session.idle")
  await env.emit("session.status", { status: { type: "busy" } })
  await env.advance(1000)
  assert.equal(env.calls.prompts.length, 0)
  assert.equal(env.calls.summaries.length, 0)
})

test("V1 cancels a retry if the session becomes busy during the async lookup", async () => {
  let release
  const env = await desktop({ get: () => new Promise((resolve) => { release = resolve }) })
  await env.emit("session.error", { error: SUBSCRIPTION_ERROR })
  await env.emit("session.idle")
  await env.advance(1000)
  await env.emit("session.status", { status: { type: "busy" } })
  release({ data: {} })
  await env.advance(0)
  assert.equal(env.calls.prompts.length, 0)
})

test("V1 guards repeated subscription failures per session, then allows retry after two minutes", async () => {
  const env = await desktop()
  const fail = async (sessionID = "session-1") => {
    await env.emit("session.error", { error: SUBSCRIPTION_ERROR }, sessionID)
    await env.emit("session.idle", {}, sessionID)
    await env.advance(1000)
  }
  await fail()
  await fail()
  assert.equal(env.calls.prompts.length, 1)
  await fail("session-2")
  assert.equal(env.calls.prompts.length, 2)
  await env.advance(120_000)
  await fail()
  assert.equal(env.calls.prompts.length, 3)
  assert.equal(env.calls.summaries.length, 0)
})

test("V1 skips subagent sessions, missing user messages, and unrelated errors", async () => {
  for (const options of [{ session: { parentID: "parent" } }, { history: [] }]) {
    const env = await desktop(options)
    await env.emit("session.error", { error: SUBSCRIPTION_ERROR })
    await env.emit("session.idle")
    await env.advance(1000)
    assert.equal(env.calls.prompts.length, 0)
    assert.equal(env.calls.summaries.length, 0)
  }
  const env = await desktop()
  await env.emit("session.error", { error: "Invalid API key" })
  await env.emit("session.idle")
  await env.advance(1000)
  assert.equal(env.calls.prompts.length, 0)
})

test("V1 preserves the existing compact-and-continue flow after a subscription retry", async () => {
  const env = await desktop()
  await env.emit("session.error", { error: SUBSCRIPTION_ERROR })
  await env.emit("session.idle")
  await env.advance(1000)
  await env.emit("session.error", { error: { message: TURN_LIMIT } })
  await env.emit("session.idle")
  await env.advance(1000)
  assert.equal(env.calls.summaries.length, 1)
  await env.emit("session.status", { status: { type: "busy" } })
  env.history.push({ info: { role: "assistant", summary: true, finish: "stop" }, parts: [] })
  await env.emit("session.idle")
  await env.advance(1000)
  assert.equal(env.calls.prompts.length, 2)
  assert.deepEqual(env.calls.prompts[1].body.parts[0].metadata, { compaction_continue: true })
})

// 中转站按「请求里带的历史轮数」限流：input 里的模型回复超过上限（Claude 100 轮，GPT 105 轮）
// 就返回 400 session_turn_limit_exceeded。OpenCode 的 compact 请求本身也带着完整历史，
// 所以压缩请求同样会被拒绝，单纯在出错后调用 compact 没有用。
//
// V2（CLI / 服务）：把这个错误改写成 OpenCode 认识的错误，交给内置的压缩逻辑处理：
// - 普通请求：改成「上下文超长」，OpenCode 会自动压缩并重试这一步，/goal 不会被暂停。
// - 压缩请求：改成 413，OpenCode 会把历史改成一条纯文本记录重新发送，中转站不再把它算成多轮。
//
// V1（桌面端）：没有改写响应的钩子。V1 的压缩请求本来就是一条纯文本消息，不会触发限制，
// 所以在会话因这个错误停下后调用压缩，再用原来的模型、变体和 agent 发一条继续消息。
//
// 指定的 subscription key / API endpoint 错误：只重试，不压缩。V2 交给内置重试策略，
// 保留最大尝试次数；V1 在空闲后发继续消息，同一会话 2 分钟内最多自动重试一次。

import { appendFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const PATTERNS = [/session_turn_limit_exceeded/, /已回复\s*\d+\s*轮[\s\S]*?达到上限/, /reached\s+\d+\s+model\s+turns/i]
const SUBSCRIPTION_ERROR = /Access denied due to invalid subscription key or wrong API endpoint\./i

const LOG_FILE = join(homedir(), ".local/share/opencode/log/auto-compact-turn-limit.log")

const CONTINUE_TEXT = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."

// 压缩或重试后这么久内再次触发同类错误，不再重复自动恢复。
const RETRY_GUARD_MS = 2 * 60_000

function isTurnLimit(text: string) {
  return PATTERNS.some((pattern) => pattern.test(text))
}

function isSubscriptionError(text: string) {
  return SUBSCRIPTION_ERROR.test(text)
}

function log(line: string) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}

function replace(response: Response, status: number, body: string) {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(body, { status, headers })
}

function errorMessage(body: string) {
  try {
    return JSON.parse(body).error.message ?? body
  } catch {
    return body
  }
}

function errorText(error: any) {
  return error instanceof Error ? error.message : String(error)
}

export default {
  id: "local.auto-compact-turn-limit",
  async setup(ctx: any) {
    await ctx.session.hook("retry", (event: any) => {
      if (!isSubscriptionError(event.error.message ?? "")) return
      const delay = Math.min(1000 * 2 ** Math.max(0, event.attempt - 2), 30_000)
      event.decision = { retry: true, delay }
      log(`${event.sessionID} subscription key / endpoint error, retrying in ${delay}ms`)
    })

    await ctx.session.hook("http.response", async (event: any) => {
      if (event.kind !== "primary" && event.kind !== "compaction") return
      if (event.response.status !== 400) return
      const body = await event.response.clone().text()
      if (!isTurnLimit(body)) return

      if (event.kind === "primary") {
        const error = { code: "context_length_exceeded", type: "invalid_request_error", message: errorMessage(body) }
        event.response = replace(event.response, 400, JSON.stringify({ error }))
        log(`${event.sessionID} turn limit hit, compacting and retrying`)
        return
      }

      event.response = replace(event.response, 413, body)
      log(`${event.sessionID} compaction hit turn limit, resending history as text`)
    })
  },
  async server(input: any) {
    const client = input.client
    // phase "waiting" / "retrying"：等出错的那一轮结束；"compacting"：已请求压缩，等压缩结束。
    const sessions = new Map<string, any>()
    const continued = new Map<string, number>()
    const retried = new Map<string, number>()

    function drop(sessionID: string, state: any) {
      if (sessions.get(sessionID) !== state) return
      clearTimeout(state.timer)
      sessions.delete(sessionID)
    }

    async function messages(sessionID: string) {
      return (await client.session.messages({ path: { id: sessionID }, throwOnError: true })).data ?? []
    }

    async function retry(sessionID: string, state: any) {
      const session = (await client.session.get({ path: { id: sessionID }, throwOnError: true })).data
      if (session?.parentID) {
        drop(sessionID, state)
        log(`${sessionID} subscription key / endpoint error in a subagent session, skipped`)
        return
      }
      const last = retried.get(sessionID)
      if (last !== undefined && Date.now() - last < RETRY_GUARD_MS) {
        drop(sessionID, state)
        log(`${sessionID} subscription key / endpoint error again right after retrying, giving up`)
        return
      }
      const user = (await messages(sessionID)).findLast(
        (m: any) => m.info.role === "user" && m.info.model && !m.parts.some((p: any) => p.type === "compaction"),
      )
      if (sessions.get(sessionID) !== state) return
      drop(sessionID, state)
      if (!user) {
        log(`${sessionID} subscription key / endpoint error but no user message found, skipped`)
        return
      }
      const { agent, model } = user.info
      retried.set(sessionID, Date.now())
      await client.session.promptAsync({
        path: { id: sessionID },
        body: {
          agent,
          model: { providerID: model.providerID, modelID: model.modelID },
          ...(model.variant ? { variant: model.variant } : {}),
          parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true, metadata: { subscription_retry: true } }],
        },
        throwOnError: true,
      })
      log(`${sessionID} subscription key / endpoint error, continuing without compaction`)
    }

    async function compact(sessionID: string, state: any) {
      const session = (await client.session.get({ path: { id: sessionID }, throwOnError: true })).data
      if (session?.parentID) {
        drop(sessionID, state)
        log(`${sessionID} turn limit hit in a subagent session, skipped`)
        return
      }
      const last = continued.get(sessionID)
      if (last && Date.now() - last < RETRY_GUARD_MS) {
        drop(sessionID, state)
        log(`${sessionID} turn limit hit again right after compacting, giving up`)
        return
      }
      const user = (await messages(sessionID)).findLast(
        (m: any) => m.info.role === "user" && m.info.model && !m.parts.some((p: any) => p.type === "compaction"),
      )
      if (sessions.get(sessionID) !== state) return
      if (!user) {
        drop(sessionID, state)
        log(`${sessionID} turn limit hit but no user message found, skipped`)
        return
      }

      state.phase = "compacting"
      state.agent = user.info.agent
      state.model = user.info.model
      log(`${sessionID} turn limit hit, compacting`)
      // 这个请求要等压缩跑完才返回，可能超过 HTTP 客户端的超时，所以压缩是否完成以会话事件为准。
      client.session
        .summarize({
          path: { id: sessionID },
          body: { providerID: state.model.providerID, modelID: state.model.modelID },
          throwOnError: true,
        })
        .catch((error: any) => {
          log(`${sessionID} summarize request ended: ${errorText(error)}`)
          if (!state.busy) drop(sessionID, state)
        })
    }

    async function resume(sessionID: string, state: any) {
      drop(sessionID, state)
      const summary = (await messages(sessionID)).findLast((m: any) => m.info.role === "assistant")?.info
      if (!summary?.summary || !summary.finish || summary.error) {
        log(`${sessionID} compaction did not finish, not continuing`)
        return
      }
      const { agent, model } = state
      continued.set(sessionID, Date.now())
      await client.session.promptAsync({
        path: { id: sessionID },
        body: {
          agent,
          model: { providerID: model.providerID, modelID: model.modelID },
          ...(model.variant ? { variant: model.variant } : {}),
          parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true, metadata: { compaction_continue: true } }],
        },
        throwOnError: true,
      })
      log(`${sessionID} compacted, continuing`)
    }

    return {
      async event({ event }: any) {
        try {
          const type = event?.type
          const sessionID = event?.properties?.sessionID
          if (!sessionID) return
          const state = sessions.get(sessionID)

          if (type === "session.error") {
            if (state) return
            const text = JSON.stringify(event.properties.error ?? "")
            if (isSubscriptionError(text)) sessions.set(sessionID, { phase: "retrying" })
            else if (isTurnLimit(text)) sessions.set(sessionID, { phase: "waiting" })
            return
          }
          if (!state) return

          if (type === "session.status" && event.properties.status?.type === "busy") {
            clearTimeout(state.timer)
            // 等待期间会话又跑起来了（用户自己发了消息或手动压缩），交给那一轮处理。
            if (state.phase !== "compacting") drop(sessionID, state)
            else state.busy = true
            return
          }

          if (type !== "session.idle") return
          if (state.phase === "compacting" && !state.busy) return
          // 一轮结束时会连着收到两次 idle，第一次发出时这一轮还没真正退出。等安静 1 秒再动手，
          // 否则新的压缩请求会挂到还没退出的那一轮上，不会被执行。
          clearTimeout(state.timer)
          state.timer = setTimeout(() => {
            const step = state.phase === "retrying" ? retry : state.phase === "waiting" ? compact : resume
            step(sessionID, state).catch((error: any) => {
              drop(sessionID, state)
              log(`${sessionID} recovery failed: ${errorText(error)}`)
            })
          }, 1000)
        } catch (error) {
          log(`event handler failed: ${errorText(error)}`)
        }
      },
    }
  },
}

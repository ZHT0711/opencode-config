// 中转站返回「已回复 N 轮，达到上限」错误时，自动对该会话执行 compact，
// 压缩完成后如果 /goal 因为这个错误被暂停，就自动 /goal resume。

import { appendFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const PATTERNS = [/已回复\s*\d+\s*轮[\s\S]*?达到上限/, /reached\s+\d+\s+model\s+turns/i]

// 同一会话在这段时间内只触发一次，避免 step.failed 和 execution.failed 重复触发。
const COOLDOWN_MS = 2 * 60_000

// 没有 goal 时，compact 完成后自动发送的消息。留空则只压缩，不自动继续。
const RESUME_PROMPT = ""

const LOG_FILE = join(homedir(), ".local/share/opencode/log/auto-compact-turn-limit.log")

// 内置 opencode.goal 插件的 RPC，只用到 get。
const Goal = {
  id: "opencode.goal",
  methods: {
    get: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: {},
    },
  },
  events: {},
}

type GoalInfo = { status: "active" | "paused" | "complete"; reason?: string }

function isTurnLimit(text: string | undefined) {
  return PATTERNS.some((pattern) => pattern.test(text ?? ""))
}

function log(line: string) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}

export default {
  id: "local.auto-compact-turn-limit",
  setup(ctx: any) {
    const controller = new AbortController()
    const lastCompact = new Map<string, number>()
    const compacting = new Set<string>()

    const compact = async (sessionID: string) => {
      const now = Date.now()
      if (now - (lastCompact.get(sessionID) ?? 0) < COOLDOWN_MS) return
      lastCompact.set(sessionID, now)
      try {
        await ctx.session.compact({ sessionID })
        compacting.add(sessionID)
        log(`${sessionID} turn limit hit, compacting`)
      } catch (error) {
        log(`${sessionID} compact failed: ${String(error)}`)
      }
    }

    const resume = async (sessionID: string) => {
      if (!compacting.delete(sessionID)) return
      try {
        const goal: GoalInfo | null = await ctx.rpc(Goal).get({ sessionID })
        // 只恢复因为轮数上限而暂停的 goal，不碰用户自己暂停或已完成的。
        if (goal?.status === "paused" && isTurnLimit(goal.reason)) {
          await ctx.session.command({ sessionID, name: "goal", text: "resume" })
          log(`${sessionID} goal resumed`)
          return
        }
        if (goal) {
          log(`${sessionID} goal is ${goal.status}, not resuming`)
          return
        }
        if (RESUME_PROMPT) {
          await ctx.session.prompt({ sessionID, text: RESUME_PROMPT })
          log(`${sessionID} resume prompt sent`)
        }
      } catch (error) {
        log(`${sessionID} resume failed: ${String(error)}`)
      }
    }

    void (async () => {
      const events = ctx.event.subscribe({
        types: [
          "session.step.failed",
          "session.execution.failed",
          "session.compaction.ended",
          "session.compaction.failed",
        ],
        signal: controller.signal,
      })
      for await (const event of events) {
        // 事件流包含其他目录的会话，只处理本实例所在目录的，避免多个实例重复处理。
        if (event.location && event.location.directory !== ctx.location.directory) continue
        const sessionID: string = event.data.sessionID
        switch (event.type) {
          case "session.step.failed":
          case "session.execution.failed": {
            const error = event.data.error
            if (isTurnLimit(`${error?.message ?? ""}\n${error?.response?.body ?? ""}`)) void compact(sessionID)
            break
          }
          case "session.compaction.ended":
            void resume(sessionID)
            break
          case "session.compaction.failed":
            compacting.delete(sessionID)
            log(`${sessionID} compaction failed: ${event.data.error?.message}`)
            break
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) log(`event stream stopped: ${String(error)}`)
    })

    return () => controller.abort()
  },
}

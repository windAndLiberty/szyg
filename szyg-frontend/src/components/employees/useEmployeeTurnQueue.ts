import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccessMode } from './EmployeeEditor'
import type { ComposerResourceChanges } from './EmployeeComposer'
import type { SessionRun } from './useConversationRuns'

export type PreparedEmployeeTurn = {
  id: string
  scope: string
  sessionKey: string
  agentId: string
  message: string
  preview: string
  model: string
  permissionMode: AccessMode
  deepThinking: boolean
  usingAutomaticModel: boolean
  attachments: string[]
  resourceChoices: ComposerResourceChanges
  locale: string
  draftOptions?: { model?: string; permissionMode?: AccessMode }
  retryUncertain?: boolean
  matchingMessages: number
  createSession?: () => Promise<string | null>
}

type QueuedTurn = PreparedEmployeeTurn & {
  state: 'waiting' | 'sending' | 'unconfirmed' | 'failed'
  confirmed?: boolean
  error?: string
  retryAfter?: number
}
export type TurnReceipt = 'accepted' | 'wait' | 'unconfirmed'
type QueueOptions = {
  ready: boolean
  runs: Record<string, SessionRun>
  deliver: (turn: PreparedEmployeeTurn, key: string) => Promise<TurnReceipt>
  errorText: (reason: unknown) => string
  sessionUnavailable: string
}

export function useEmployeeTurnQueue(options: QueueOptions) {
  const [items, setItems] = useState<QueuedTurn[]>([])
  const queue = useRef(items)
  const latest = useRef(options)
  latest.current = options
  const mounted = useRef(false)

  const change = useCallback((update: (rows: QueuedTurn[]) => QueuedTurn[]) => {
    queue.current = update(queue.current)
    if (mounted.current) setItems(queue.current)
  }, [])

  const enqueue = (turn: PreparedEmployeeTurn) => change(rows => [...rows, {...turn, state: 'waiting'}])
  const remove = (id: string) => change(rows => rows.filter(row => row.id !== id || row.state === 'sending'))
  const retry = (id: string) => change(rows => rows.map(row => row.id === id && (row.state === 'failed' || row.state === 'unconfirmed')
    ? {...row, state: 'waiting', error: undefined, retryAfter: undefined, retryUncertain: row.retryUncertain || row.state === 'unconfirmed'} : row))

  const confirm = useCallback((sessionKey: string, agentId: string, runId: string) => {
    const turn = queue.current.find(row => row.id === runId && row.sessionKey === sessionKey && row.agentId === agentId)
    if (!turn || turn.confirmed) return
    if (turn.state === 'unconfirmed') change(rows => rows.filter(row => row.id !== runId))
    else change(rows => rows.map(row => row.id === runId ? {...row, confirmed: true} : row))
  }, [change])

  const pump = useCallback(() => {
    if (!mounted.current || !latest.current.ready) return
    const seen = new Set<string>()
    for (const turn of queue.current) {
      if (seen.has(turn.scope)) continue
      seen.add(turn.scope)
      if (turn.state !== 'waiting' || latest.current.runs[turn.sessionKey] || (turn.retryAfter ?? 0) > Date.now()) continue
      // Claim the head synchronously. Polls, terminal events and new input can all wake this queue.
      change(rows => rows.map(row => row.id === turn.id ? {...row, state: 'sending'} : row))
      void (async () => {
        try {
          const key = turn.sessionKey || await turn.createSession?.()
          if (!mounted.current) return
          if (!key) throw new Error(latest.current.sessionUnavailable)
          if (!turn.sessionKey) {
            // Messages typed while this employee's first chat was opening belong to that same chat.
            change(rows => rows.map(row => row.scope === turn.scope && !row.sessionKey ? {...row, sessionKey: key} : row))
          }
          const result = await latest.current.deliver(turn, key)
          if (!mounted.current) return
          if (result === 'accepted') {
            change(rows => rows.filter(row => row.id !== turn.id))
          } else if (result === 'unconfirmed') {
            // A lost acknowledgement can follow a real execution. Only an exact run event
            // or an explicit retry of the same request may resolve an ambiguous submission.
            change(rows => rows.flatMap(row => row.id !== turn.id ? [row] : row.confirmed ? [] : [{...row, state: 'unconfirmed'}]))
          } else {
            // Native admission has not happened. Wait for the Gateway projection to catch up.
            change(rows => rows.map(row => row.id === turn.id ? {...row, state: 'waiting', retryAfter: Date.now() + 1500} : row))
          }
        } catch (reason) {
          if (mounted.current) change(rows => rows.map(row => row.id === turn.id
            ? {...row, state: 'failed', error: latest.current.errorText(reason)} : row))
        }
      })()
    }
  }, [change])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    for (const run of Object.values(options.runs)) {
      if (run.runId && run.status !== 'unknown') confirm(run.sessionKey, run.agentId, run.runId)
    }
    pump()
  }, [items, options.ready, options.runs, confirm, pump])
  const hasWaiting = items.some(row => row.state === 'waiting')
  useEffect(() => {
    if (!options.ready || !hasWaiting) return
    const timer = window.setInterval(pump, 2000)
    return () => window.clearInterval(timer)
  }, [options.ready, hasWaiting, pump])

  return { items, enqueue, retry, remove, confirm }
}

import { useEffect, useRef, useState } from 'react'
import { CircleAlert, Clock3, Film, LoaderCircle } from 'lucide-react'
import { apiGet, ApiHttpError, toUserFacingMessage } from '@/lib/api'
import { useI18n } from '@/lib/i18n'
import { DirectorAssetPreview, localAsset } from './DirectorMedia'
import type { SessionRun } from './useConversationRuns'

type OpenClaw = NonNullable<NonNullable<Window['electronAPI']>['openClaw']>
type Output = {id: string; kind: 'render' | 'generation'}
export type DirectorRender = {
  job_id: string
  kind: Output['kind']
  status: 'checking' | 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'unavailable'
  url?: string
  error?: string
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const taskId = /^[a-zA-Z0-9_-]{1,96}$/
const completed = (job: DirectorRender) => ['succeeded', 'failed', 'interrupted', 'unavailable'].includes(job.status)
const outputKey = (item: Output) => item.kind + ':' + item.id
const director = 'xiaoyu-director'

async function readOutput(output: Output): Promise<DirectorRender> {
  const {kind, id} = output
  if (kind === 'render') {
    const job = await apiGet<DirectorRender>('/api/director/jobs/' + id + '/render')
    if (job.job_id !== id) throw new Error('Mismatched render receipt')
    return {...job, kind}
  }
  const job = await apiGet<{task_id: string; status: string; video_url?: string; error?: unknown}>('/api/video/managed/tasks/' + id)
  if (job.task_id !== id) throw new Error('Mismatched video receipt')
  const asset = job.video_url && localAsset(job.video_url)
  const url = asset && asset.kind === 'video' ? asset.url : undefined
  const status = job.status === 'succeeded' ? (url ? 'succeeded' : 'checking')
    : ['cancelled','canceled','expired'].includes(job.status) ? 'interrupted'
    : job.status === 'failed' ? 'failed'
    : ['running','processing','generating'].includes(job.status) ? 'running'
    : ['queued','pending','submitted'].includes(job.status) ? 'queued' : 'checking'
  return {job_id:id, kind, status, url, error:typeof job.error === 'string' && job.error ? toUserFacingMessage(job.error) : undefined}
}

export function useDirectorRenders(api: OpenClaw | undefined, sessionKey: string, agentId: string, active: boolean,
  watchingTurn: boolean, runs: Record<string, SessionRun>) {
  const [cache, setCache] = useState<Record<string, DirectorRender[]>>({})
  const monitors = useRef(new Map<string, {settling: number; timer?: number}>())
  const snapshots = useRef(new Map<string, DirectorRender[]>())
  const selected = active && agentId === director ? sessionKey : ''
  const running = Object.values(runs).filter(run => run.agentId === director).map(run => run.sessionKey)
  if (selected && watchingTurn) running.push(selected)
  const runningKeys = [...new Set(running)].sort().join('|')
  const busy = useRef(new Set<string>())
  busy.current = new Set(running)

  useEffect(() => {
    const workers = monitors.current
    const previous = snapshots.current
    return () => {
      for (const worker of workers.values()) clearTimeout(worker.timer)
      workers.clear()
      previous.clear()
    }
  }, [api])

  useEffect(() => {
    if (!api?.sessions.directorRenders) return
    for (const key of new Set([selected, ...runningKeys.split('|')].filter(Boolean))) {
      const existing = monitors.current.get(key)
      if (existing) { existing.settling = 3; continue }
      const monitor: {settling: number; timer?: number} = {settling:3}
      monitors.current.set(key,monitor)
      const isCurrent = () => monitors.current.get(key) === monitor

      let firstRead = true
      async function refresh() {
        const previous = snapshots.current.get(key) || []
        const known = new Map(previous.map(job => [outputKey({kind:job.kind,id:job.job_id}), job]))
        let outputs: Output[] = []
        let retryDelay = 2000
        try {
          const response = await api!.sessions.directorRenders({sessionKey:key,agentId:director})
          if (!isCurrent()) return
          outputs = (response.outputs ?? (response.jobs || []).map(id => ({id,kind:'render' as const})))
            .filter(item => item.kind === 'generation' ? taskId.test(item.id) : item.kind === 'render' && uuid.test(item.id)).slice(0,16)
        } catch {
          // Previously bound receipts can still be settled while the transcript reconnects.
          outputs = previous.map(job => ({id:job.job_id,kind:job.kind}))
          retryDelay = 5000
        }
        const receipts = new Map(outputs.map(item => [outputKey(item),item]))
        for (const job of previous.filter(job => !completed(job))) {
          const output = {id:job.job_id,kind:job.kind}
          receipts.set(outputKey(output),output)
        }
        if (!isCurrent()) return
        const jobs = await Promise.all([...receipts].map(async ([identity,output]) => {
          const old = known.get(identity)
          if (old && completed(old) && !firstRead) return old
          try { return await readOutput(output) }
          catch (error) {
            // A missing route during a desktop service update also returns 404.
            // Only a task lookup from the account or render store can end polling.
            if (error instanceof ApiHttpError && [404,410].includes(error.status) &&
                ['当前账号找不到这个视频任务', '这个视频任务已过期', '导演任务不存在', '未找到此渲染任务'].includes(error.message)) {
              return {job_id:output.id, kind:output.kind, status:'unavailable' as const}
            }
            retryDelay = 10000
            return old ?? {job_id:output.id, kind:output.kind, status:'checking' as const}
          }
        }))
        if (!isCurrent()) return
        firstRead = false
        if (JSON.stringify(previous) !== JSON.stringify(jobs)) {
          snapshots.current.set(key,jobs)
          setCache(current => ({...current,[key]:jobs}))
        }
        if (busy.current.has(key) || monitor.settling-- > 0 || jobs.some(job => !completed(job))) {
          monitor.timer = window.setTimeout(refresh,retryDelay)
        } else {
          monitors.current.delete(key)
        }
      }
      void refresh()
    }
  }, [api, selected, runningKeys])

  return selected ? cache[selected] ?? [] : []
}

export default function DirectorRenderStatus({jobs, delivered}: {jobs: DirectorRender[]; delivered: (url: string) => boolean}) {
  const { t } = useI18n()
  const visible = jobs.filter((job,index) => !completed(job) ||
    ((job.kind === 'generation' || index === 0) && (!job.url || !delivered(job.url))))
  return visible.map(job => {
    const Icon = job.status === 'running' ? LoaderCircle : job.status === 'queued' ? Clock3 : job.url ? Film : CircleAlert
    const label = job.kind === 'generation' ? {
      unavailable:'director.taskUnavailable', checking:'director.videoChecking', queued:'director.videoQueued', running:'director.videoRunning', succeeded:'director.renderReady',
      failed:'director.videoFailed', interrupted:'director.videoInterrupted',
    } as const : {
      unavailable:'director.taskUnavailable', checking:'director.videoChecking', queued:'director.renderQueued', running:'director.renderRunning', succeeded:job.url ? 'director.renderReady' : 'director.renderUnavailable',
      failed:'director.renderFailed', interrupted:'director.renderInterrupted',
    } as const
    return <div key={job.kind + ':' + job.job_id} className="max-w-lg rounded-xl border bg-card px-3 py-2.5">
      <div role="status" className="flex items-center gap-2 text-sm">
        <Icon className={'h-4 w-4 shrink-0 ' + (job.status === 'running' ? 'animate-spin text-accent-ink' : 'text-muted-foreground')} />
        {t(label[job.status])}
      </div>
      {job.status === 'succeeded' && job.url && <DirectorAssetPreview url={job.url}/>}
      {job.error &&
        <p className="mt-1 break-words text-xs text-muted-foreground">{job.error}</p>}
    </div>
  })
}

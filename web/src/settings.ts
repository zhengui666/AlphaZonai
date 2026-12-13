import type { Settings } from '../../src/settings.ts'
import type { modelRoutes } from '../../src/model-routes.ts'
import type { Target } from '../../src/strategy.ts'

export type Preferences = {
  writable: true
  model: Awaited<ReturnType<ReturnType<typeof modelRoutes>['settings']>>
  data: Omit<Settings['data'], 'agentToken'> & { agentTokenConfigured: boolean }
  nautilus: Omit<Settings['nautilus'], 'strategyToken'> & { strategyTokenConfigured: boolean }
  review: Settings['review']
}

export type Section = 'data' | 'review' | 'nautilus'

export function changes(section: Section, saved: Pick<Preferences, Section>, form: FormData, targets: Target[]) {
  const patch: Record<string, unknown> = {}
  const value = (key: string) => String(form.get(key) ?? '')
  const secret = (key: string) => {
    if (form.has('clearToken')) patch[key] = ''
    else if (value(key)) patch[key] = value(key)
  }

  if (section === 'nautilus') {
    const { python, targetsRevision } = saved.nautilus
    if (value('python') !== python) patch.python = value('python')
    if (JSON.stringify(targets) !== JSON.stringify(saved.nautilus.targets)) {
      patch.targets = targets
      patch.targetsRevision = targetsRevision
    }
    secret('strategyToken')
  } else if (section === 'data') {
    const data = saved.data
    for (const key of ['catalog', 'stateDir', 'host', 'accessTeam', 'accessAud'] as const)
      if (value(key) !== (data[key] ?? '')) patch[key] = value(key)
    if (Number(value('port')) !== data.port) patch.port = Number(value('port'))
    const sources: typeof data.factorSources = {}
    for (const key of ['local', 'public'] as const) {
      const lines = value(key).split('\n').map(line => line.trim()).filter(Boolean)
      if (lines.join('\n') !== (data.factorSources?.[key] ?? []).join('\n')) sources[key] = lines
    }
    if (Object.keys(sources).length) patch.factorSources = sources
    secret('agentToken')
  } else {
    for (const key of ['time', 'language', 'objective'] as const)
      if (value(key) !== saved.review[key]) patch[key] = value(key)
    if (form.has('enabled') !== saved.review.enabled) patch.enabled = form.has('enabled')
  }
  return patch
}

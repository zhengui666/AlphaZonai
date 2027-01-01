import type { Settings } from '../../src/settings.ts'
import type { modelRoutes } from '../../src/model-routes.ts'
import type { Target } from '../../src/strategy.ts'

export type Preferences = {
  writable: true
  model: Awaited<ReturnType<ReturnType<typeof modelRoutes>['settings']>>
  data: Settings['data']
  nautilus: Omit<Settings['nautilus'], 'strategyToken'> & { strategyTokenConfigured: boolean }
  review: Settings['review']
}

export type Section = 'data' | 'review' | 'nautilus'

export function hasModelSettings({models, defaults, profiles, connected, chatGPTConnected, providers}: Preferences['model']) {
  return !!(models.length || providers?.length || defaults || Object.keys(profiles).length || connected || chatGPTConnected)
}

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
  } else {
    for (const key of ['time', 'language', 'objective'] as const)
      if (value(key) !== saved.review[key]) patch[key] = value(key)
    if (form.has('enabled') !== saved.review.enabled) patch.enabled = form.has('enabled')
  }
  return patch
}

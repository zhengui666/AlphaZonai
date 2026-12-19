import type {ReviewContext} from '../../src/review-analysis.ts'

export function reviewSources(refs:string[], context:ReviewContext) {
  return refs.flatMap(ref => {
    const [source,kind,...values] = ref.split('/')
    const fees = context.feeTotals.find(group => group.ref===ref)
    return (fees?.sourceReportIds ?? [source]).map(id => {
      const report = context.reports.find(r => r.ref===id || r.sourceReportIds?.includes(id))
      return {ref,id,kind,values:values.map(decodeURIComponent),fees,report}
    })
  })
}

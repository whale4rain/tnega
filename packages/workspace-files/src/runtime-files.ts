/** Generated persistence is not an edit to the user's project. Keep config,
 * memory, skills and project artifacts visible rather than hiding all .tnega. */
export function isRuntimeFile(path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  return normalized.startsWith('.tnega/sessions/')
    || normalized.startsWith('.tnega/spill/')
    || normalized.startsWith('.tnega/blackboard/')
    || normalized.startsWith('.tnega/uploads/')
    || normalized === '.tnega/memory/.history.jsonl'
    || normalized === '.tnega/memory/.candidates.jsonl'
    || /^\.tnega\/run-v\d+\.jsonl$/.test(normalized)
    || /^\.tnega\/subagents\/[^/]+\/session\.jsonl$/.test(normalized)
    || /^\.tnega\/projects\/[^/]+\/blackboard\//.test(normalized)
    || /^\.tnega\/projects\/[^/]+\/agents\/[^/]+\/session\.jsonl$/.test(normalized)
}

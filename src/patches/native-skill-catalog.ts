import { createHash } from 'node:crypto'

export const NATIVE_SKILL_CATALOG_SHA256 = '73ca7d1000c323994b27ad9d73ef1cb6a93e4d2cfa6bbfd87de6277bc4e67cf0'

/** Refresh native user-skill reads without introducing a second catalog or changing invocation authority. */
export function patchNativeSkillCatalog(source: string): string {
  // Native CSS module names encode the build directory. Pin the entire behavior function,
  // which is identical in the official npm artifact and the pinned Desktop source build.
  const behaviorStart = source.indexOf('function apply(ctx){')
  const behaviorEnd = source.indexOf('exports.apply=apply;', behaviorStart)
  if (
    !source.includes('id:`@deepseek-ai/dsh-client-ui-skill`') ||
    behaviorStart < 0 ||
    behaviorEnd <= behaviorStart ||
    createHash('sha256').update(source.slice(behaviorStart, behaviorEnd)).digest('hex') !==
      NATIVE_SKILL_CATALOG_SHA256
  ) {
    throw Error('Native skill client differs from pinned 0.2.2-rc.5')
  }
  const replace = (from: string, to: string) => {
    if (source.split(from).length !== 2) {
      throw Error('Native skill catalog anchor changed')
    }
    source = source.replace(from, to)
  }
  const start = source.indexOf('const fetchCatalog=sessionId=>{')
  const end = source.indexOf('const invalidate=key=>{', start)
  if (start < 0 || end <= start) {
    throw Error('Native skill catalog cache block changed')
  }
  replace(
    source.slice(start, end),
    `const fetchCatalog=(sessionId,fresh=false)=>{const existing=fetches.get(sessionId);if(existing!==void 0&&(!fresh||existing.pending))return existing;existing?.abort.abort();const abort=new AbortController();const promise=(async()=>{if(sessions.binding(sessionId)===void 0)throw new Error('skill catalog requires a retained session "'+sessionId+'"');return sessions.using(sessionId,{source:"skillCatalog",signal:abort.signal},async reference=>{abort.signal.throwIfAborted();const state=reference.binding.session.getSnapshot();if(state.openState!=="open")throw state.openError??new Error("session is not open");const result=await skills.list({sessionId},abort.signal);abort.signal.throwIfAborted();if(!result.ok)throw new Error('skills/list failed: '+result.error.code+': '+result.error.message);return result.value.skills})})();const entry={promise,abort,pending:true,settled:existing?.settled};fetches.set(sessionId,entry);promise.then(skills=>{if(abort.signal.aborted||fetches.get(sessionId)!==entry)return;const previous=entry.settled;entry.pending=false;entry.settled=skills;if(previous===void 0||JSON.stringify(previous.map(skill=>skill.name))!==JSON.stringify(skills.map(skill=>skill.name)))notifyLexicon(sessionId)},()=>{if(fetches.get(sessionId)!==entry)return;fetches.delete(sessionId);if(entry.settled!==void 0)notifyLexicon(sessionId)});return entry};`
  )
  replace(
    'const skills=await fetchCatalog(session.sessionId).promise;',
    'const skills=await fetchCatalog(session.sessionId,true).promise;'
  )
  replace(
    'fetchCatalog(session.sessionId).promise.catch(()=>{})',
    'fetchCatalog(session.sessionId,true).promise.catch(()=>{})'
  )
  replace(
    'const settled=fetches.get(session.sessionId)?.settled;if(settled!==void 0)return open(settled);const entry=fetchCatalog(session.sessionId);',
    'const entry=fetchCatalog(session.sessionId,true);'
  )
  return source
}

import { getHostService, listRegisteredTools } from '../../../shared/host-contracts'
import { service } from '../history/history'

interface RestrictableTools {
  restrict?: (options: { deny: string[] }) => () => void
}

interface RoutableAgent {
  ctx?: {
    get?: (name: string) => unknown
    tools?: RestrictableTools
  }
}

interface AgentsListService {
  list?: () => RoutableAgent[]
}

interface ToolSchemasService {
  schemas?: () => Array<{ name?: unknown }>
}

export interface KnowledgeToolRoutingHost {
  get?: (name: string) => unknown
  on: (event: string, listener: () => void) => (() => void) | void
  logger?: {
    warn?: (...args: unknown[]) => void
  }
  [key: string]: unknown
}

/** Use Mnemon's native View operations; legacy convenience tools advertise sources which may be manual-only or absent. */
export function installKnowledgeToolRouting(host: KnowledgeToolRoutingHost): () => void {
  const masks = new Map<RoutableAgent, { key: string; dispose: () => void }>()
  let changing = false
  let closed = false
  let queued = false
  const serviceHost = host as Parameters<typeof service>[0]

  const refresh = () => {
    if (changing || closed) {
      return
    }
    changing = true
    try {
      const agentsService = service(serviceHost, 'agents') as AgentsListService | undefined
      const agents = agentsService?.list?.() ?? []
      for (const [agent, mask] of masks) {
        if (!agents.includes(agent)) {
          masks.delete(agent)
          mask.dispose()
        }
      }
      const toolsService = service(serviceHost, 'tools') as ToolSchemasService | undefined
      const names = listRegisteredTools(toolsService)
        .map((t) => t.name)
        .filter(
          (n): n is string =>
            typeof n === 'string' &&
            n.startsWith('mnemon_') &&
            !['mnemon_view_route', 'mnemon_view_action'].includes(n)
        )
        .sort()
      const key = names.join(',')
      for (const agent of agents) {
        const tools = getHostService<RestrictableTools>(agent.ctx, 'tools')
        if (!tools?.restrict) {
          continue
        }
        const old = masks.get(agent)
        if (old?.key === key) {
          continue
        }
        if (old) {
          masks.delete(agent)
          old.dispose()
        }
        if (names.length) {
          const dispose = tools.restrict({ deny: names })
          masks.set(agent, { key, dispose })
        }
      }
    } finally {
      changing = false
    }
  }

  const schedule = () => {
    if (queued || changing || closed) {
      return
    }
    queued = true
    queueMicrotask(() => {
      queued = false
      try {
        refresh()
      } catch (e) {
        host.logger?.warn?.('PX 知识工具路由未更新：%s', String(e))
      }
    })
  }

  const offCreated = host.on('agent/created', schedule)
  const offTools = host.on('tools/change', schedule)
  refresh()
  return () => {
    closed = true
    offCreated?.()
    offTools?.()
    for (const mask of masks.values()) {
      mask.dispose()
    }
    masks.clear()
  }
}

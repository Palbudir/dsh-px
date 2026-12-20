import { useEffect, useState, useSyncExternalStore } from 'react'
import { getHostService } from '../../../shared/host-contracts'
import { selectedSession } from '../../../shared/native-navigation'
import {
  memoryNavigation,
  skillAnchorName,
  type MemoryNavigationHost,
  type SkillPageRequest
} from './workspace-navigation'
import { RoleHubPanel } from './role-hub-panel'
import { catalogueCreatedSession, type CreatedSessionCatalog } from './created-session-client'
import type { MemoryPanelProps } from './memory-panel'

interface SessionListSnapshot {
  current?: string
  byId: Record<string, { id: string; displayTitle?: string; retainedBy?: Readonly<Record<string, number>> }>
}

interface PluginNavigationService {
  openBundle?: (id: string) => void
}

export interface MemoryWorkspaceHost extends MemoryNavigationHost {
  get?: (name: string) => unknown
  pluginNavigation?: PluginNavigationService
  sessions: Omit<CreatedSessionCatalog, 'list'> & {
    list: {
      subscribe: (listener: () => void) => () => void
      getSnapshot: () => SessionListSnapshot
    }
  }
  uiWorkspace: {
    pxRoleNavigationVersion?: number
    openSession: (id: string) => void
    startSession?: (
      workspaceId: string | undefined,
      options?: { clearPreviousDraft?: boolean; agentPreset?: string }
    ) => Promise<unknown> | unknown
  }
  sidebarRight: {
    openTabIn: (sessionId: string, kind: string) => void
  }
}

export function registerMemoryWorkspace(
  host: MemoryWorkspaceHost,
  Panel: (props: MemoryPanelProps) => unknown
) {
  let stopped = false
  let requestedSkill: SkillPageRequest | undefined
  let requestedView: { serial: number; mode: 'directory' | 'materials' } | undefined
  let requestSerial = 0
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) {
      listener()
    }
  }
  const skillRequests = {
    getSnapshot: () => requestedSkill,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    reset: () => {
      if (!requestedSkill) {
        return
      }
      requestedSkill = undefined
      emit()
    }
  }
  const viewRequests = {
    getSnapshot: () => requestedView,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
  const openSettings = () => {
    const navigation = getHostService<PluginNavigationService>(host, 'pluginNavigation')
    if (!navigation?.openBundle) {
      throw Error('原生插件配置入口尚未加载，请从左侧“插件”打开 Mnemon。')
    }
    navigation.openBundle('dsh-mnemon')
  }
  const Main = () => {
    const sessions = useSyncExternalStore(host.sessions.list.subscribe, host.sessions.list.getSnapshot)
    const id = selectedSession(sessions, null)
    const skillRequest = useSyncExternalStore(skillRequests.subscribe, skillRequests.getSnapshot)
    const viewRequest = useSyncExternalStore(viewRequests.subscribe, viewRequests.getSnapshot)
    const [hub, setHub] = useState(false)
    useEffect(() => {
      if (!viewRequest) {
        return
      }
      setHub(viewRequest.mode === 'directory')
    }, [viewRequest?.serial])
    const directory = (hub && !skillRequest) || !id
    return (
      <div
        className="px-ui"
        style={{ height: '100%', minWidth: 0, display: 'flex', flexDirection: 'column' }}
      >
        <div className="px-actions" style={{ margin: '16px 20px 0', flexShrink: 0 }}>
          <button onClick={() => host.layout.selectPanel(null)}>返回会话</button>
          <button
            aria-pressed={directory}
            onClick={() => {
              skillRequests.reset()
              setHub(true)
            }}
          >
            角色与会话
          </button>
          {id && (
            <button
              aria-pressed={!directory}
              onClick={() => {
                skillRequests.reset()
                setHub(false)
              }}
            >
              当前角色资料
            </button>
          )}
          {id && <span className="px-muted">{sessions.byId[id]?.displayTitle ?? '当前会话'}</span>}
        </div>
        {directory ? (
          <RoleHubPanel
            prepareCreatedSession={(target: string) => catalogueCreatedSession(host.sessions, target)}
            nativeNavigation={
              host.sessions.pxRoleTransportVersion === 1 && host.uiWorkspace.pxRoleNavigationVersion === 1
            }
            currentSessionId={id ?? undefined}
            titles={sessions.byId}
            openSession={(target: string) => {
              host.uiWorkspace.openSession(target)
              setHub(false)
            }}
          />
        ) : id ? (
          <Panel
            prepareCreatedSession={(target: string) => catalogueCreatedSession(host.sessions, target)}
            key={id}
            sessionId={id}
            skillRequest={skillRequest?.sessionId === id ? skillRequest : undefined}
            visible={true}
            openSession={(target: string) => host.uiWorkspace.openSession(target)}
            openKnowledge={() => navigation.openNative()}
            openSettings={openSettings}
            openTasks={() => {
              host.uiWorkspace.openSession(id)
              host.sidebarRight.openTabIn(id, 'dsh-px-taskflow')
            }}
          />
        ) : (
          <div style={{ padding: 24 }}>
            <h2>角色与记忆</h2>
            <p>先从左侧打开一个会话，即可查看该角色的记忆、经历和项目知识。</p>
            <p className="px-muted">查看其他会话不会改变它绑定的角色，也不会自动启动任务。</p>
            <button onClick={openSettings}>高级：Mnemon 配置</button>
          </div>
        )}
      </div>
    )
  }
  const Icon = ({ size = 20 }: { size?: number }) => (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M12 5c-3-2-6-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1Zm0 0v15" />
    </svg>
  )
  const navigation = memoryNavigation(host, Main, Icon, undefined, {
    reset: skillRequests.reset
  })
  const ReturnOverlay = () => {
    const panelInfo = useSyncExternalStore(host.layout.panelInfo.subscribe, host.layout.panelInfo.getSnapshot)
    const navState = useSyncExternalStore(navigation.subscribeState, navigation.getSnapshot)
    if (panelInfo.activePanelId !== 'mnemon' || !navState.nativeActive) {
      return null
    }
    return (
      <div
        className="px-ui"
        style={{
          position: 'fixed',
          bottom: 24,
          right: 24,
          zIndex: 1100,
          pointerEvents: 'auto'
        }}
      >
        <button
          type="button"
          className="px-primary"
          style={{
            borderRadius: 999,
            padding: '8px 16px',
            boxShadow: '0 6px 18px rgba(15, 23, 42, 0.14)'
          }}
          onClick={() => navigation.open()}
        >
          ← 返回角色与记忆
        </button>
      </div>
    )
  }
  const stopReturnOverlay = host.slots.inject('shell.overlay', () =>
    host.slots.register({ name: 'shell.overlay', id: 'dsh-px-memory-return', order: 94 }, ReturnOverlay)
  )
  const openWithMode = (mode: 'directory' | 'materials', id?: string) => {
    if (id) {
      host.uiWorkspace.openSession(id)
    }
    requestedView = { serial: ++requestSerial, mode }
    emit()
    navigation.open()
  }
  return {
    ...navigation,
    openSkill: (sessionId: string, name: string) => {
      if (stopped) {
        return false
      }
      const current = selectedSession(host.sessions.list.getSnapshot(), null)
      if (!skillAnchorName({ page: 'skills/library', seed: 'name:' + name, sessionId }, current)) {
        return false
      }
      requestedSkill = { serial: ++requestSerial, sessionId, name }
      emit()
      navigation.openSkillView()
      return true
    },
    open: (id?: string) => {
      if (id) {
        host.uiWorkspace.openSession(id)
      }
      navigation.open()
    },
    openDirectory: (id?: string) => openWithMode('directory', id),
    openMaterials: (id?: string) => openWithMode('materials', id),
    dispose: () => {
      stopped = true
      stopReturnOverlay()
      navigation.dispose()
      listeners.clear()
      requestedSkill = undefined
      requestedView = undefined
    }
  }
}

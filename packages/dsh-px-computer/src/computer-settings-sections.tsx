import { cardStyle, controlStyle } from '../../shared/ui'
import type { AccessPolicy } from './authorization'
import type { EnvironmentSummary } from './environment-provider'
import type {
  RoleVmBgJob,
  RoleVmDropzoneListing,
  RoleVmHostStatus,
  RoleVmPresetInfo,
  RoleVmSummary
} from '../../shared/role-vm-contract'
import type { ActivityEntry } from './runtime'
import type { ComputerSettings } from './settings'

interface CheckboxEvent {
  target: { checked: boolean }
}

interface SelectEvent {
  target: { value: string }
}

export interface View {
  settings: ComputerSettings
  environments?: EnvironmentSummary[]
  vmHost?: RoleVmHostStatus
  vmPresets?: RoleVmPresetInfo[]
  roleVm?: RoleVmSummary
  roleVmBgJobs?: RoleVmBgJob[]
  roleVmDropzone?: RoleVmDropzoneListing
  session: {
    policy?: AccessPolicy
    observedApps?: Array<{ key: string; label: string }>
    observedSites?: string[]
    paused: boolean
    apps: Array<{ key: string; label: string }>
    sites: string[]
    log: ActivityEntry[]
  }
  status: {
    cuaEnabled: boolean
    cuaGuardActive: boolean
    cuaTrackedHandles: number
    cuaBlockedHandles: number
    browserOpen: boolean
    browserHeldElsewhere: boolean
    browserUseClaimed?: boolean
    browserUseProvider?: string
    browsers?: Array<{
      sessionId: string
      generation: string
      mode: string
      phase: string
      activeCalls: number
      title?: string
      role?: string
      error?: string
    }>
    edgeExtension: boolean
    platform: string
  }
}

export const BROWSER_LABEL: Record<string, string> = {
  off: '关闭',
  isolated: '独立浏览器（不保存登录）',
  profile: 'PX 专用浏览器（保存在其中的登录）',
  extension: '接管我的 Edge（需 Playwright 扩展）'
}

const EXTENSION_URL = 'https://microsoftedge.microsoft.com/addons/search/playwright%20extension'

export function ComputerSettingsCard({
  view,
  busy,
  onAct
}: {
  view: View
  busy: boolean
  onAct: (action: Record<string, unknown>) => Promise<unknown>
}): unknown {
  const s = view.settings
  return (
    <div style={{ ...cardStyle, margin: '12px 0' }}>
      <label style={{ display: 'block', marginBottom: 6 }}>
        <input
          type="checkbox"
          disabled={busy}
          checked={s.desktop}
          onChange={(e: CheckboxEvent) => void onAct({ action: 'settings', desktop: e.target.checked })}
        />{' '}
        官方 Windows 桌面操作（CUA）与 PX 安全护栏
      </label>
      <p className="px-muted" style={{ marginTop: 0 }}>
        默认开启，由官方 <code>ui-cua</code> / <code>app-cast</code>{' '}
        后台优先驱动，应用级授权可在官方设置中管理。 PX 硬安全护栏（
        {view.status.cuaGuardActive ? '运行中' : '未就绪'}
        {view.status.cuaBlockedHandles > 0 ? ` · 已拦阻 ${view.status.cuaBlockedHandles} 个受保护句柄` : ''}）
        会直接拦截终端、安全/UAC 窗口、密码管理器、远程控制、DSH
        自身、危险按键与外部公共渠道调用；关闭此开关将拒绝本机
        <code>cua</code> / <code>cua_run_code</code>。
      </p>

      <label style={{ display: 'block', marginTop: 10 }}>
        PX 本地 Edge 浏览器
        <select
          aria-label="浏览器模式"
          style={{ ...controlStyle, width: '100%', marginTop: 6 }}
          disabled={busy}
          value={s.browser}
          onChange={(e: SelectEvent) => void onAct({ action: 'settings', browser: e.target.value })}
        >
          {Object.entries(BROWSER_LABEL).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {s.browser !== 'off' && s.browser !== 'extension' && (
        <label style={{ display: 'block', marginTop: 8 }}>
          <input
            type="checkbox"
            disabled={busy}
            checked={s.headless}
            onChange={(e: CheckboxEvent) => void onAct({ action: 'settings', headless: e.target.checked })}
          />{' '}
          后台运行浏览器（不显示窗口）
        </label>
      )}
      {s.browser === 'isolated' && (
        <p className="px-muted">
          每个会话使用自己的临时 Edge
          实例，与日常浏览器的标签和登录分开。后台运行时不显示窗口，也不占用系统鼠标。
        </p>
      )}
      {s.browser === 'extension' && (
        <p className="px-muted">
          {view.status.edgeExtension
            ? '已检测到 Playwright 扩展。每次连接时 Edge 会打开确认页，由你选择共享哪个标签页。'
            : '尚未在 Edge 中检测到 Playwright 扩展。请先从 Edge 扩展商店安装 “Playwright Extension”，安装由你自己完成。'}{' '}
          {!view.status.edgeExtension && (
            <a href={EXTENSION_URL} target="_blank" rel="noreferrer">
              打开扩展商店
            </a>
          )}
        </p>
      )}
      {s.browser !== 'off' && s.browser !== 'isolated' && (
        <p className="px-muted">这个模式包含登录状态：完全权限会话直接访问，其余模式首次访问网站前询问。</p>
      )}
      {s.browser !== 'off' && view.status.browserUseProvider && !view.status.browserUseClaimed && (
        <p className="px-muted">
          当前全局浏览器能力槽位由 <code>{view.status.browserUseProvider}</code>{' '}
          占用；如需独占切换请先停用对应浏览器插件。
        </p>
      )}

      <label style={{ display: 'block', marginTop: 10 }}>
        <input
          type="checkbox"
          disabled={busy}
          checked={s.independentInstances === true}
          onChange={(e: CheckboxEvent) =>
            void onAct({ action: 'settings', independentInstances: e.target.checked })
          }
        />{' '}
        允许独立应用输入桥（px-input-bridge，可选）
        <span className="px-muted" style={{ display: 'block', marginTop: 4 }}>
          使用应用内虚拟输入，不移动你的鼠标。普通窗口不会因此获得后台输入能力；当前适配 Minecraft 26.3 的独立
          Fabric 实例。
        </span>
      </label>
    </div>
  )
}

export function ComputerPermissionsSection({
  view,
  busy,
  onAct
}: {
  view: View
  busy: boolean
  onAct: (action: Record<string, unknown>) => Promise<unknown>
}): unknown {
  const s = view.settings
  const apps = view.session.observedApps ?? view.session.apps ?? []
  const sites = view.session.observedSites ?? view.session.sites ?? []
  const appEnabled = s.desktop || s.independentInstances === true
  return (
    <>
      {view.session.policy === 'full' && (
        <p role="status">
          本会话为完全权限：已开启能力内的普通操作直接执行，无需设置始终允许。敏感动作仍单独确认。
        </p>
      )}
      {view.session.policy === 'never' && (
        <p role="status">
          本会话关闭了确认提示，但不是完全权限。请在下方授权应用或网站；需要敏感动作确认时，先切换到“工作区内修改”等可询问模式。
        </p>
      )}
      {(apps.length > 0 || sites.length > 0) && (
        <details style={{ ...cardStyle, margin: '12px 0' }} open>
          <summary>应用与网站授权</summary>
          <p className="px-muted">
            这里列出本会话已识别的浏览器网站或独立输入桥目标；未获允许的目标也可直接授权。设置后让 Agent
            重试，不会自动重放之前的动作。
          </p>
          {apps.map((app) => (
            <div key={app.key} className="px-actions">
              <span style={{ flex: 1 }}>{app.label}</span>
              {view.session.policy === 'full' && <span className="px-muted">随完全权限允许</span>}
              {view.session.policy !== 'full' &&
                !s.alwaysAllowApps.some((a) => a.key === app.key) &&
                (view.session.apps.some((a) => a.key === app.key) ? (
                  <span className="px-muted">本会话已允许</span>
                ) : (
                  <button
                    style={controlStyle}
                    disabled={busy || view.session.paused || !appEnabled}
                    onClick={() => void onAct({ action: 'allow-app', key: app.key })}
                  >
                    本会话允许
                  </button>
                ))}
              {s.alwaysAllowApps.some((a) => a.key === app.key) ? (
                <span className="px-muted">始终允许</span>
              ) : view.session.policy !== 'full' ? (
                <button
                  style={controlStyle}
                  disabled={busy || view.session.paused || !appEnabled}
                  onClick={() => void onAct({ action: 'always-allow-app', key: app.key, label: app.label })}
                >
                  设为始终允许
                </button>
              ) : null}
            </div>
          ))}
          {sites.map((site) => (
            <div key={site} className="px-actions">
              <span style={{ flex: 1 }}>{site}</span>
              {view.session.policy === 'full' && <span className="px-muted">随完全权限允许</span>}
              {view.session.policy !== 'full' &&
                !s.alwaysAllowSites.includes(site) &&
                (view.session.sites.includes(site) ? (
                  <span className="px-muted">本会话已允许</span>
                ) : (
                  <button
                    style={controlStyle}
                    disabled={busy || view.session.paused || s.browser === 'off'}
                    onClick={() => void onAct({ action: 'allow-site', site })}
                  >
                    本会话允许
                  </button>
                ))}
              {s.alwaysAllowSites.includes(site) ? (
                <span className="px-muted">始终允许</span>
              ) : view.session.policy !== 'full' ? (
                <button
                  style={controlStyle}
                  disabled={busy || view.session.paused || s.browser === 'off'}
                  onClick={() => void onAct({ action: 'always-allow-site', site })}
                >
                  设为始终允许
                </button>
              ) : null}
            </div>
          ))}
        </details>
      )}

      {(s.alwaysAllowApps.length > 0 || s.alwaysAllowSites.length > 0) && (
        <details style={{ ...cardStyle, margin: '12px 0' }}>
          <summary>始终允许（所有会话）</summary>
          {s.alwaysAllowApps.map((app) => (
            <div key={app.key} className="px-actions">
              <span style={{ flex: 1 }}>{app.label}</span>
              <button
                style={controlStyle}
                disabled={busy}
                onClick={() => void onAct({ action: 'forget-app', key: app.key })}
              >
                撤销
              </button>
            </div>
          ))}
          {s.alwaysAllowSites.map((site) => (
            <div key={site} className="px-actions">
              <span style={{ flex: 1 }}>{site}</span>
              <button
                style={controlStyle}
                disabled={busy}
                onClick={() => void onAct({ action: 'forget-site', site })}
              >
                撤销
              </button>
            </div>
          ))}
        </details>
      )}
    </>
  )
}

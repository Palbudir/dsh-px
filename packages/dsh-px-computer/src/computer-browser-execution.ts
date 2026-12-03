/**
 * Browser, browser-resource, and confirmation tool builders for dsh-px-computer.
 */
import { accessPolicy } from './authorization'
import {
  browserImages,
  browserText,
  checkBrowserArgs,
  currentTabUrl,
  pageUrlOf,
  redactTabTitles,
  siteOf,
  targetSite,
  uploadSummary,
  type BrowserSessions,
  type BrowserToolSpec
} from './browser'
import type {
  AskOrRefuse,
  ComputerHostContext,
  RegisteredComputerTool,
  ToolBuilder
} from './computer-tool-runtime'
import { driverSession } from './desktop'
import type { BrowserResourceWaits } from './resource-wait'
import { ComputerUseRefusal, modelSeesImages, type SessionStates } from './runtime'
import type { SettingsStore } from './settings'

export interface BrowserExecutionDeps {
  ctx: ComputerHostContext
  settings: SettingsStore
  states: SessionStates
  browsers: BrowserSessions
  resourceWaits: BrowserResourceWaits
  askOrRefuse: AskOrRefuse
  tool: ToolBuilder
}

export function createBrowserTool(deps: BrowserExecutionDeps, spec: BrowserToolSpec): RegisteredComputerTool {
  const { ctx, settings, states, browsers, askOrRefuse, tool } = deps
  return tool(
    'browser',
    spec,
    (args) => String(args.url ?? spec.name),
    ['url', 'action', 'element', 'text', 'key'],
    async (args, run, s, signal) => {
      const current = settings.read()
      checkBrowserArgs(spec.name, args)
      if (spec.name === 'browser_take_screenshot' && !(await modelSeesImages(ctx, s.agent, signal))) {
        throw new ComputerUseRefusal('当前模型不支持图片，请改用 browser_snapshot。')
      }
      const signedIn = current.browser !== 'isolated'
      const cwd = s.agent.session.header.cwd
      const label = driverSession(s.id)
      if (signedIn && browsers.pageUnknown(s.id)) {
        const listed = await browsers.call(s.id, cwd, label, 'browser_tabs', { action: 'list' }, signal)
        browsers.setUrl(s.id, currentTabUrl(browserText(listed)))
      }
      const site = targetSite(spec.name, args, browsers.currentUrl(s.id))
      const where =
        current.browser === 'extension'
          ? ['你的 Edge', 'your Edge']
          : ['PX 专用浏览器', 'the PX browser profile']
      const siteGranted = (target: string): boolean =>
        states.granted(s.id, `site|${target}`) || settings.alwaysAllowsSite(target)
      const grantSite = async (target: string, landed: boolean): Promise<void> => {
        states.observe(s.id, `site|${target}`, target)
        if (siteGranted(target) || accessPolicy(ctx, s.agent) === 'full') {
          return
        }
        await askOrRefuse(
          run,
          signal,
          `访问 ${target}`,
          landed
            ? `页面已跳转到 ${target}。允许 DSH 在本会话中使用${where[0]}读取并操作这个网站吗？该浏览器可能保留你的登录状态。`
            : `允许 DSH 在本会话中使用${where[0]}访问并操作 ${target} 吗？该浏览器可能保留你的登录状态。`,
          `${landed ? `The page moved to ${target}. ` : ''}Allow DSH to open and operate ${target} in ${where[1]} for this session? It may hold your signed-in state.`,
          `browser use: site access ${target}`,
          true
        )
        states.grant(s.id, `site|${target}`, target)
      }
      if (signedIn && site) {
        await grantSite(site, false)
      }
      if (spec.name === 'browser_file_upload') {
        const files = uploadSummary(args)
        if (files.length > 0) {
          await askOrRefuse(
            run,
            signal,
            '上传文件',
            `即将向 ${site ?? '当前网页'} 上传：${files.join('、')}。允许吗？`,
            `About to upload ${files.join(', ')} to ${site ?? 'the current page'}. Allow?`,
            `browser use: upload ${files.length} file(s)`
          )
        }
      }
      const result = await browsers.call(s.id, cwd, label, spec.name, args, signal)
      let text = browserText(result)
      if (result.isError) {
        throw new Error(text || `${spec.name} 失败`)
      }
      const landed = siteOf(pageUrlOf(text) ?? '')
      if (signedIn && landed && landed !== site) {
        await grantSite(landed, true)
      }
      if (signedIn && spec.name === 'browser_tabs' && accessPolicy(ctx, s.agent) !== 'full') {
        text = redactTabTitles(text, siteGranted)
      }
      const sees = browserImages(result).length > 0 && (await modelSeesImages(ctx, s.agent, signal))
      return {
        text: text || '完成。',
        images: sees ? browserImages(result) : [],
        target: landed ?? site ?? spec.name
      }
    }
  )
}

export function createBrowserResourceTool(deps: BrowserExecutionDeps): RegisteredComputerTool {
  const { browsers, resourceWaits, tool } = deps
  return tool(
    'browser',
    {
      name: 'computer_browser_resource',
      description:
        '查看浏览器是否可用，或创建原生后台作业等待释放。wait 会立即返回作业编号，可以继续其他工作，通过 job_output 收取通知或 job_kill 取消。通知不预留浏览器、不授予权限、不重放动作。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['status', 'wait'] },
          timeout_ms: { type: 'integer', minimum: 1000, maximum: 60000 }
        }
      }
    },
    () => '浏览器占用',
    ['action'],
    async (args, _run, session, signal) => {
      if (args.action === 'status') {
        return { text: JSON.stringify(browsers.availability(session.id)), images: [] }
      }
      const waiting = resourceWaits.start(session.agent, Number(args.timeout_ms ?? 30000), signal)
      return {
        text: JSON.stringify({
          ...waiting,
          message: '等待由原生后台作业处理。继续其他独立工作，完成后重新观察浏览器。'
        }),
        images: []
      }
    }
  )
}

export function createConfirmTool(
  deps: Pick<BrowserExecutionDeps, 'askOrRefuse' | 'tool'>
): RegisteredComputerTool {
  const { askOrRefuse, tool } = deps
  return tool(
    'confirm',
    {
      name: 'computer_confirm',
      description:
        '在执行需要用户确认的电脑或浏览器动作之前调用（删除、对外发送或提交、付款、修改账号权限、安装软件等）。用户批准后只对描述的那一步有效；未获批准时不要执行，并在回复中说明。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'category'],
        properties: {
          action: {
            type: 'string',
            maxLength: 300,
            description:
              '即将执行的具体动作，写清对象和内容，例如“在 Outlook 中把草稿《周报》发送给 li@example.com”'
          },
          category: {
            type: 'string',
            enum: ['delete', 'send', 'submit', 'purchase', 'account', 'install', 'settings', 'other'],
            description: '动作类别'
          }
        }
      }
    },
    (args) => String(args.category ?? 'confirm'),
    ['category', 'action'],
    async (args, run, _session, signal) => {
      const action = String(args.action ?? '').trim()
      if (!action) {
        throw new ComputerUseRefusal('请写明要确认的具体动作')
      }
      await askOrRefuse(
        run,
        signal,
        '这一步',
        `即将执行：${action}。允许吗？`,
        `About to: ${action}. Allow?`,
        `computer use: confirm ${String(args.category)}: ${action}`
      )
      return {
        text: '用户已批准这一步。只执行刚才描述的动作；若对象或内容有变化，需要重新确认。',
        images: []
      }
    }
  )
}

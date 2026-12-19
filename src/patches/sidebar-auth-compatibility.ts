import { replaceExactOnce, sha256Hex, verifySourceSha256 } from './patch-primitives'

export const SIDEBAR_AUTH_SOURCE = {
  name: 'dsh-better-sidebar',
  version: '0.35.1',
  integrity:
    'sha512-rpAIr0m0sAMsH4ZnxDM8qoHbOmzc4DbpjGxr6kk497eyZsVmhH8hsn4kSUT8L96fTJ45aeHHZ8peWeTDFSJPXw==',
  sourceSha256: 'cd8c7a1b91a5069ef68e3dcdaf502462b09015257e9ed5c6fc9e33e9ea991cb0',
  patchedSha256: 'cd8c7a1b91a5069ef68e3dcdaf502462b09015257e9ed5c6fc9e33e9ea991cb0',
  patchId: 'px-sidebar-native-auth-v3'
} as const

/** Applied only to a private copied payload, never to an installed package or pnpm's shared store. */
export function patchSidebarAuthentication(source: string): { code: string; sha256: string } {
  verifySourceSha256(source, SIDEBAR_AUTH_SOURCE.sourceSha256, '侧栏来源与已核验版本不一致，拒绝应用认证补丁')
  if (
    !source.includes('const call = connection.admit;') ||
    !source.includes('async function sessionRootOf(base)')
  ) {
    throw new Error('侧栏认证或目录合约已变化，拒绝应用补丁')
  }
  // Upstream 0.35.1 natively uses connection.admit and preserves session cwd via sessionRootOf/isAdoptableTop.
  const sha256 = sha256Hex(source)
  if (sha256 !== SIDEBAR_AUTH_SOURCE.patchedSha256) {
    throw Error('侧栏服务端摘要不一致：' + sha256)
  }
  return { code: source, sha256 }
}

export const SIDEBAR_CLIENT_SOURCE = {
  sourceSha256: 'c91bea861fff855799c1f5c436eff5939f1656d2d01913b90c741e0227fab678',
  patchedSha256: '439b1b573da25340184467e6bc13b57b0799bafbf7d8326717757770b0a98dc5',
  patchId: 'px-sidebar-native-client-v7'
} as const

/** Native shell owns transport/auth; HTML receives an absolute path before the upstream URL codec. */
export function patchSidebarClientTransport(source: string): { code: string; sha256: string } {
  verifySourceSha256(source, SIDEBAR_CLIENT_SOURCE.sourceSha256, '侧栏客户端来源与固定版本不一致')
  if (!source.includes('globalThis.__DSH_TRANSPORT__?.streamBaseUrl')) {
    throw Error('侧栏原生连接合约已变化')
  }
  const code = patchSidebarLocalFileLinks(patchSidebarHtmlViewer(source))
  const sha256 = sha256Hex(code)
  if (sha256 !== SIDEBAR_CLIENT_SOURCE.patchedSha256) {
    throw Error('侧栏客户端补丁摘要不一致：' + sha256)
  }
  return { code, sha256 }
}

/** Reuse the sidebar's path resolver; do not change file contents, native addresses or sandbox policy. */
export function patchSidebarHtmlViewer(source: string): string {
  const ready = '!showEmpty && load.status === "ready" && (0, react.createElement)(load.viewer.component, {'
  const loading = '!showEmpty && load.status === "loading" &&'
  const path =
    '\t\t\t\t\t\t\t\tscope,\n\t\t\t\t\t\t\t\tpath,\n\t\t\t\t\t\t\t\ttitle,\n\t\t\t\t\t\t\t\tviewerId: load.viewer.id,'
  for (const match of [ready, loading, path]) {
    if (source.split(match).length !== 2) {
      throw Error('侧栏 HTML 查看器合约已变化')
    }
  }
  const waiting =
    '(load.status === "ready" && ["html", "markdown"].includes(load.viewer.id) && !isAbsolutePath$1(path) && !scope.cwd)'
  const unsafeSettings =
    /\s*settings: \{ toggles: \[\{\s*key: "htmlViewerNoSandbox",[\s\S]*?key: "htmlViewerDefaultUnsafe",[\s\S]*?\}\] \},/u
  if (!unsafeSettings.test(source)) {
    throw Error('侧栏 HTML 设置合约已变化')
  }
  return source
    .replace(unsafeSettings, '')
    .replace(loading, `!showEmpty && (load.status === "loading" || ${waiting}) &&`)
    .replace(
      ready,
      `!showEmpty && load.status === "ready" && !${waiting} && (0, react.createElement)(load.viewer.component, {`
    )
    .replace(
      path,
      path.replace(
        '\n\t\t\t\t\t\t\t\tpath,',
        '\n\t\t\t\t\t\t\t\tpath: ["html", "markdown"].includes(load.viewer.id) ? resolveSidebarPath(scope.cwd, path) : path,'
      )
    )
}

export const SIDEBAR_EDITOR_SOURCE = {
  sourceSha256: 'c55b0a9e83d00b9e28cd1fe6e868017a2513e5004ce81514c833b2391a546b18',
  patchedSha256: '8d5ae7a149046ef00a818c54bdbe968b7e1a4465b47c7bd425a25da1cb75f35b',
  patchId: 'px-sidebar-native-html-v6'
} as const

/** Retain the upstream editor/draft/save controls; delegate preview bytes to the PX native-file renderer. */
export function patchSidebarHtmlRenderer(source: string): { code: string; sha256: string } {
  verifySourceSha256(source, SIDEBAR_EDITOR_SOURCE.sourceSha256, '侧栏编辑器来源与固定版本不一致')
  const start =
    'html && mode === "preview" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: ['
  const end = '})] }),\n\t\t\tselectionSettings.enabled && selectionPopup.popup !== null'
  let code = replaceExactOnce(
    source,
    start,
    'html && mode === "preview" && (ctx.get("pxHtmlPreview") ? (0, react.createElement)(ctx.get("pxHtmlPreview").component, {scope, path, content: draft ?? content, dirty, truncated: readOnly, className: editor_module_css_default.editorHtml}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [',
    '侧栏 HTML 渲染合约已变化'
  )
  code = replaceExactOnce(
    code,
    end,
    '})] })),\n\t\t\tselectionSettings.enabled && selectionPopup.popup !== null',
    '侧栏 HTML 渲染合约已变化'
  )
  // Upstream 0.33.0 natively preserves in-flight draft edits on save and resolves document Markdown images via pathImages.
  code = patchSidebarLocalFileLinks(code)
  const sha256 = sha256Hex(code)
  if (sha256 !== SIDEBAR_EDITOR_SOURCE.patchedSha256) {
    throw Error('侧栏 HTML 补丁产物摘要不一致：' + sha256)
  }
  return { code, sha256 }
}

/** Ordinary local file links use the native tab registry; heading anchors remain Markdown-only. */
export function patchSidebarLocalFileLinks(source: string): string {
  return replaceExactOnce(
    source,
    'if (!MARKDOWN_EXT_RE.test(path) && (!allLocalFiles || fragment !== "" && !isHostLineFragment(fragment))) return null;',
    'if (!MARKDOWN_EXT_RE.test(path) && fragment !== "" && !isHostLineFragment(fragment)) return null;',
    '侧栏 Markdown 文件导航合约已变化'
  )
}

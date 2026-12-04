/**
 * Curated Windows desktop tool catalog exposed to the model.
 */

const int = (description: string) => ({ type: 'integer', description })
const num = (description: string) => ({ type: 'number', description })
const PID = int('进程 id（来自 computer_list_windows）')
const WINDOW = int('窗口 id（来自 computer_list_windows）')
const ELEMENT = int('最近一次 computer_get_window_state 中的元素编号 [N]')
const DELIVERY = {
  type: 'string',
  enum: ['background', 'foreground'],
  description:
    '默认 background。后台不可用就停止；foreground 需要面板允许并取得本会话对此窗口的前台授权，不自动回退'
}

export type DesktopKind = 'discover' | 'read' | 'act' | 'launch'

export interface DesktopTool {
  name: string
  driver: string
  kind: DesktopKind
  description: string
  parameters: Record<string, unknown>
  /** Needs an image-capable model. */
  vision?: boolean
  /** Driver argument names that accept the PX session label. */
  session?: boolean
  /** Arguments copied to the driver; PX-only arguments are handled separately. */
  pass: readonly string[]
  /** Activity-log argument summary. */
  log: readonly string[]
}

const windowSchema = (extra: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  additionalProperties: false,
  required: ['pid', 'window_id', ...required],
  properties: { pid: PID, window_id: WINDOW, ...extra }
})

export const DESKTOP_TOOLS: readonly DesktopTool[] = [
  {
    name: 'computer_list_apps',
    driver: 'list_apps',
    kind: 'discover',
    description:
      '列出本机应用。默认只列出正在运行的应用；提供 query 时按名称搜索已安装应用。返回的 launch_path 可直接交给 computer_launch_app。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { query: { type: 'string', description: '按应用名称搜索（不区分大小写）' } }
    },
    pass: [],
    log: ['query']
  },
  {
    name: 'computer_list_windows',
    driver: 'list_windows',
    kind: 'discover',
    description: '列出可操作的顶层窗口及其 pid 和 window_id。受保护的应用不会出现在结果中。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pid: int('只列出这个进程的窗口'),
        on_screen_only: { type: 'boolean', description: '只列出当前在屏幕上的窗口' }
      }
    },
    pass: ['pid', 'on_screen_only'],
    log: ['pid']
  },
  {
    name: 'computer_get_window_state',
    driver: 'get_window_state',
    kind: 'read',
    session: true,
    description:
      '观察一个窗口：返回带编号 [N] 的界面元素树；当前模型支持图片时附带截图。每次动作前后都要重新观察，编号只对最近一次观察有效。界面复杂时用 query 过滤。最小化的窗口无法截图。',
    parameters: windowSchema({
      query: { type: 'string', description: '只返回标签或值包含该文字的元素（及其上级）' },
      max_elements: { type: 'integer', minimum: 20, maximum: 600, description: '最多返回的元素数，默认 200' },
      include_accessibility_tree: {
        type: 'boolean',
        description: '是否构建 UIA 元素树；游戏或 3D 界面可设为 false，跳过 UIA 并直接截图'
      },
      include_screenshot: { type: 'boolean', description: '是否附截图，默认在支持图片的模型上附带' }
    }),
    pass: ['pid', 'window_id', 'query', 'max_elements', 'include_screenshot', 'include_accessibility_tree'],
    log: ['query']
  },
  {
    name: 'computer_zoom',
    driver: 'zoom',
    kind: 'read',
    vision: true,
    description:
      '放大最近一次窗口截图中的矩形区域（宽不超过 500 像素）以看清小字或图标，最多放大 4 倍。点击放大图使用 computer_click 的 from_zoom:true；新观察或动作后需重新放大。',
    parameters: windowSchema({ x1: num('左'), y1: num('上'), x2: num('右'), y2: num('下') }, [
      'x1',
      'y1',
      'x2',
      'y2'
    ]),
    pass: ['pid', 'window_id', 'x1', 'y1', 'x2', 'y2'],
    log: []
  },
  {
    name: 'computer_click',
    driver: 'click',
    kind: 'act',
    session: true,
    description:
      '点击窗口中的元素。优先用 element_index；只有元素树里没有目标（画布、视频、自绘界面）时才用截图像素坐标 x、y。',
    parameters: windowSchema({
      element_index: ELEMENT,
      x: num('截图中的 X 像素（左上角为原点）'),
      y: num('截图中的 Y 像素'),
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '默认 left' },
      count: { type: 'integer', minimum: 1, maximum: 3, description: '点击次数，默认 1' },
      from_zoom: {
        type: 'boolean',
        description: 'x/y 是否来自最近一次 computer_zoom 放大图；不能同时指定元素编号'
      },
      delivery_mode: DELIVERY
    }),
    pass: ['pid', 'window_id', 'element_index', 'x', 'y', 'button', 'count', 'from_zoom', 'delivery_mode'],
    log: ['element_index', 'x', 'y', 'button', 'count']
  },
  {
    name: 'computer_type_text',
    driver: 'type_text',
    kind: 'act',
    session: true,
    description:
      '向窗口当前焦点输入文字（不含 Enter、Tab 等按键，按键请用 computer_press_key）。输入前先观察确认焦点；新式 Windows 应用需要提供 element_index。',
    parameters: windowSchema(
      {
        text: { type: 'string', description: '要输入的文字' },
        element_index: ELEMENT,
        delivery_mode: DELIVERY
      },
      ['text']
    ),
    pass: ['pid', 'window_id', 'text', 'element_index', 'delivery_mode'],
    log: ['text', 'element_index']
  },
  {
    name: 'computer_press_key',
    driver: 'press_key',
    kind: 'act',
    session: true,
    description:
      '按一个键，可带修饰键。修饰键与组合键只支持已授权的 foreground 投递。键名：return、tab、escape、up、down、left、right、space、delete、home、end、pageup、pagedown、f1–f12、字母或数字。不允许 Windows 键。',
    parameters: windowSchema(
      {
        key: { type: 'string', description: '键名' },
        modifiers: { type: 'array', items: { type: 'string' }, description: 'ctrl、shift、alt' },
        element_index: ELEMENT,
        delivery_mode: DELIVERY
      },
      ['key']
    ),
    pass: ['pid', 'window_id', 'key', 'modifiers', 'element_index', 'delivery_mode'],
    log: ['key', 'modifiers']
  },
  {
    name: 'computer_hotkey',
    driver: 'hotkey',
    kind: 'act',
    session: true,
    description:
      '按组合键，例如 ["ctrl","s"]。只支持已授权的 foreground 投递；后台组合键不会发送。不允许 Windows 键。',
    parameters: windowSchema(
      {
        keys: { type: 'array', items: { type: 'string' }, minItems: 2, description: '修饰键加一个普通键' },
        delivery_mode: DELIVERY
      },
      ['keys']
    ),
    pass: ['pid', 'window_id', 'keys', 'delivery_mode'],
    log: ['keys']
  },
  {
    name: 'computer_set_value',
    driver: 'set_value',
    kind: 'act',
    session: true,
    description: '直接设置可编辑元素（文本框、滑块等）的值，替换原有内容。',
    parameters: windowSchema({ element_index: ELEMENT, value: { type: 'string', description: '新值' } }, [
      'element_index',
      'value'
    ]),
    pass: ['pid', 'window_id', 'element_index', 'value'],
    log: ['element_index', 'value']
  },
  {
    name: 'computer_scroll',
    driver: 'scroll',
    kind: 'act',
    session: true,
    description: '滚动窗口。需要滚动嵌套区域时给出该区域内的截图坐标 x、y。',
    parameters: windowSchema(
      {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', minimum: 1, maximum: 50, description: '滚动格数，默认 3' },
        by: { type: 'string', enum: ['line', 'page'], description: '默认 line' },
        x: num('截图中的 X 像素'),
        y: num('截图中的 Y 像素'),
        delivery_mode: DELIVERY
      },
      ['direction']
    ),
    pass: ['pid', 'window_id', 'direction', 'amount', 'by', 'x', 'y', 'delivery_mode'],
    log: ['direction', 'amount', 'by']
  },
  {
    name: 'computer_drag',
    driver: 'drag',
    kind: 'act',
    session: true,
    description: '在窗口内按住拖动，坐标为截图像素。',
    parameters: windowSchema(
      {
        from_x: num('起点 X'),
        from_y: num('起点 Y'),
        to_x: num('终点 X'),
        to_y: num('终点 Y'),
        delivery_mode: DELIVERY
      },
      ['from_x', 'from_y', 'to_x', 'to_y']
    ),
    pass: ['pid', 'window_id', 'from_x', 'from_y', 'to_x', 'to_y', 'delivery_mode'],
    log: ['from_x', 'from_y', 'to_x', 'to_y']
  },
  {
    name: 'computer_launch_app',
    driver: 'launch_app',
    kind: 'launch',
    description:
      '启动应用，可能切换前台。优先使用 computer_list_apps 返回的 launch_path，或商店应用的 aumid；也可给出名称或 .exe 完整路径。不能附带命令行参数。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        launch_path: { type: 'string', description: 'computer_list_apps 返回的 launch_path' },
        aumid: { type: 'string', description: '商店应用的 AUMID' },
        name: { type: 'string', description: '应用名称' },
        path: { type: 'string', description: '.exe 的完整路径' }
      }
    },
    pass: ['launch_path', 'aumid', 'name', 'path'],
    log: ['name', 'aumid', 'launch_path', 'path']
  },
  {
    name: 'computer_move_pointer',
    driver: 'move_pointer',
    kind: 'act',
    vision: true,
    description:
      '移动真实鼠标指针并悬停，不点击。用于查看提示文字。目标窗口须已处于前台；x/y 来自最近一次完整窗口截图，不是放大图或屏幕绝对坐标。移动后重新观察；在锁定鼠标的 3D 视图中应改用相对输入。',
    parameters: windowSchema(
      {
        x: num('完整窗口截图中的 X'),
        y: num('完整窗口截图中的 Y'),
        delivery_mode: {
          type: 'string',
          enum: ['foreground'],
          description: '显式前台操作，复用本会话的窗口授权'
        }
      },
      ['x', 'y', 'delivery_mode']
    ),
    pass: ['pid', 'window_id', 'x', 'y', 'delivery_mode'],
    log: ['x', 'y']
  },
  {
    name: 'computer_bounded_input',
    driver: 'bounded_input',
    kind: 'act',
    vision: true,
    description:
      '在已授权且已处于前台的窗口持续按键、按住鼠标或相对移动，可组合使用。单次最长 10 秒，默认优先短动作；完成、失焦、Esc、取消或控制端失联后释放。适用于游戏、3D 视图等连续操作；不会自动激活窗口。执行后必须重新观察。',
    parameters: windowSchema(
      {
        keys: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 6,
          description: '同时按住的键，例如 ["w", "space"]；支持字母、数字、方向键、修饰键及 F1～F12'
        },
        buttons: {
          type: 'array',
          items: { type: 'string', enum: ['left', 'right', 'middle'] },
          maxItems: 2,
          description: '同时按住的鼠标按钮'
        },
        duration_ms: {
          type: 'integer',
          minimum: 10,
          maximum: 10000,
          description: '持续毫秒数；初次操作建议 100～300'
        },
        dx: {
          type: 'integer',
          minimum: -2000,
          maximum: 2000,
          description: '这段时间内鼠标相对向右位移；负数向左'
        },
        dy: {
          type: 'integer',
          minimum: -2000,
          maximum: 2000,
          description: '这段时间内鼠标相对向下位移；负数向上'
        },
        delivery_mode: {
          type: 'string',
          enum: ['foreground'],
          description: '必须显式为 foreground，复用本会话对此窗口的前台授权'
        }
      },
      ['duration_ms', 'delivery_mode']
    ),
    pass: ['pid', 'window_id', 'keys', 'buttons', 'duration_ms', 'dx', 'dy', 'delivery_mode'],
    log: ['keys', 'buttons', 'duration_ms', 'dx', 'dy']
  },
  {
    name: 'computer_bring_to_front',
    driver: 'bring_to_front',
    kind: 'act',
    description: '把窗口切到前台。复用本会话对此窗口的前台授权；后台模式会拒绝。',
    parameters: windowSchema({}),
    pass: ['pid', 'window_id'],
    log: []
  },
  {
    name: 'computer_invoke_menu',
    driver: 'invoke_menu',
    kind: 'act',
    session: true,
    description:
      '按菜单路径逐级打开并执行菜单项，例如 ["文件","另存为…"]。路径不明确时失败，不会退回按坐标点击。',
    parameters: windowSchema(
      {
        path: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16, description: '菜单路径' }
      },
      ['path']
    ),
    pass: ['pid', 'window_id', 'path'],
    log: ['path']
  }
]

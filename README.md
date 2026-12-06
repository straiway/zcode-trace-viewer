# ZCode 模型调用轨迹查看器

> 非官方工具，与 ZCode 及其开发方无关。

本地、只读地查看 ZCode 每次调用模型的**完整**请求与响应。

官方的「模型调用轨迹」面板只读文件尾部、最多 200 条，并且不展示历史里的工具调用、请求头、工具定义、原始请求体。
这个工具把 `~/.zcode/cli/rollout/model-io-<会话ID>.jsonl` 里存的内容全部显示出来。

不改 ZCode 本体，不改轨迹文件，不联网。

![总览：会话栏、调用时间线与详情](docs/screenshots/01-overview-1440-light.png)

![出错调用的详情：错误横幅与完整请求](docs/screenshots/f02-error-call.png)

## 启动

### 当作 App 用

双击「应用程序」里的 **ZCode 轨迹查看器**。它是一个独立的 App：有自己的图标，窗口、程序坞图标、⌘Tab 条目都和浏览器分开，
不依赖 Chrome。窗口里显示的就是 `index.html`，由系统自带的 WebKit 渲染。

- 安装：到 [Releases](https://github.com/straiway/zcode-trace-viewer/releases) 下载 `ZCodeTraceViewer-macOS-<版本>-universal.zip`，
  解压后把 App 拖进「应用程序」。要求 macOS 13 及以上，Apple 芯片和 Intel 都可以；
  本机还要有 `python3`（装了 Xcode 命令行工具就有：`xcode-select --install`）。
- 首次打开：App 没有经过 Apple 公证，第一次会被 Gatekeeper 拦下。到「系统设置 → 隐私与安全性」里点「仍要打开」，
  或者先在终端执行 `xattr -cr "/Applications/ZCode 轨迹查看器.app"`。
- 关掉窗口就是退出。本地服务是 App 的子进程，App 退出（包括被强制退出）它就跟着退出，不在后台留进程。
- 窗口的位置和大小会记住。
- `⌘R` 重新载入页面；拷贝、粘贴、全选用系统的 `⌘C` `⌘V` `⌘A`；页面自己的单键快捷键见下文。
- 从源码构建：`script/build-app.sh`（需要 Xcode 命令行工具，里面有 Swift 编译器），产物在 `build/bin/`。
  加 `--universal` 出同时支持 Apple 芯片和 Intel 的版本，加 `--zip` 再打一个发布用的 zip 包，加 `--install` 复制一份到 `/Applications`。
- 运行期文件只有 `~/Library/Application Support/ZCodeTraceViewer/server.log`（本地服务的输出，出问题时先看它）。
- App 已经开着时再双击，只是切回它的窗口。
- 卸载：把 App 拖进废纸篓，再删掉上面那个目录。

### 从命令行启动

```sh
script/start.sh        # 等价于 python3 script/serve.py
```

启动器只用 Python 3 标准库，只监听 127.0.0.1，地址带随机 token，会自动打开浏览器。

| 参数 | 作用 |
|---|---|
| `--dir 目录` | 额外纳入一个轨迹目录，可重复 |
| `--zcode-dir 目录` | ZCode 数据目录，默认 `~/.zcode/cli` |
| `--port 端口` | 指定端口，默认自动挑空闲端口 |
| `--no-open` | 不自动打开浏览器 |
| `--idle-exit 秒` | 连续这么多秒没有任何请求就自动退出；页面开着时每 30 秒发一次心跳 |

App 启动本地服务时另带 `--exit-with-parent`（服务随 App 一起退出），它要求启动方把一根管道接到服务的标准输入上，不需要手工使用。

也可以直接打开 `index.html`，把轨迹目录或 `.jsonl` 文件拖进页面。拖拽模式下没有会话标题和实时跟随；
启用透明加密的办公电脑上，浏览器可能读不到明文，这种情况请用启动器。

## 功能

- **会话栏**：列出磁盘上还有轨迹文件的会话，按项目分组，显示标题、ID、大小，子代理归在父会话下面。
- **调用时间线**：每次调用一行，带时间、来源（主循环 / 子代理 / 上下文压缩 / 标题生成等）、新增消息数、输入输出 token、耗时和响应摘要；
  上方是 token 走势条。可按文本、来源、状态、模型筛选；文本筛选也会全文检索消息与提示词正文（后台异步扫描，命中的调用陆续并入）。
- **调用详情**，六个页签：
  - 消息：发给模型的完整消息。可按角色（系统 / 用户 / 助手 / 工具）和片段类型（文本 / 推理 / 工具调用 / 工具结果）过滤，
    可只看相对上一次调用新增的消息，可在本次调用内搜索。
  - 工具定义：每个工具的名称、描述、参数 schema。
  - 请求：请求头、system 提示词、线路格式的 messages、工具定义、SDK 消息。
  - 响应：文本、推理、工具调用、token 用量、服务端元数据、错误堆栈。
  - 元数据：记录的全部字段，以及压缩记录的还原对账表。
  - 原始 JSON：这一行存储的原样，以及还原后的样子。
- **折叠**：每条消息、每个片段、JSON 树的每个节点、三个栏位都能折叠；长内容默认折叠；可按角色设置默认展开态。
- **实时跟随**：读取正在写入的会话的新内容。
- 明暗主题：跟随系统（默认）/ 浅色 / 深色三态，点按钮或按 `T` 循环；跟随档按钮高亮，自动响应系统深浅切换。

## 快捷键

| 键 | 作用 |
|---|---|
| `↑` `↓` | 切换到上一次 / 下一次调用 |
| `Enter` | 在会话列表里打开当前会话 |
| `/` | 聚焦调用筛选框 |
| `N` | 只看本次调用新增的消息 |
| `E` / `Shift`+`E` | 全部展开 / 全部折叠消息 |
| `F` | 开关实时跟随 |
| `[` `]` | 显示或隐藏会话栏 / 时间线 |
| `R` | 重新加载当前会话 |
| `T` | 切换明暗主题 |
| `Esc` | 关闭弹窗或清空搜索 |

## 数据说明

- 每行一条记录：`type / requestId / traceId / turnId / attempt / startedAt / durationMs / model / querySource / request / response / error / modelIOReset`。
- `request` 里有三份消息：规范格式 `messages`、`sdkMessages`、线路格式 `body.messages`。
- 开启「完整保留模型 I/O」后的记录是自包含的；更早的压缩记录只存增量或最近一段，查看器按文件顺序把它接回去，
  接不上的地方用横幅和对账表标出来，不会假装完整。
- 还原算法与官方面板一致；多做的地方（校验偏移、对账缺口）在 `index.html` 里 CORE 块的注释中有说明。

## 已知限制

- 只列磁盘上还有轨迹文件的会话。ZCode 默认模式下，轨迹目录最多保留 3 个会话文件（源码里的 `MAX_ROLLOUT_FILES`），
  每新建一个会话文件就删最旧的，单个文件上限 64MB；开启「完整保留」后才不删。所以更早的会话在这里看不到，
  会话栏里也就不会出现那些项目。
- 压缩记录只保留了最近一段时，更早的消息不在文件里。
- 首次打开几百 MB 的文件需要索引几秒到十几秒，有进度条。
- 在 Chrome 和 App 自带的 WebKit 里验证过；直接用 Safari 浏览器打开未测。

## 测试

```sh
node --test tests/*.test.mjs                                           # core、Worker、页面静态检查
python3 -B -m unittest tests/test_serve.py                            # 启动器
node tests/make-fixture.mjs && node tests/ui-smoke.mjs --fixture      # 合成轨迹的界面冒烟（出错、缺口、重置、坏行等）
node tests/ui-smoke.mjs --largest                                     # 真实轨迹的界面冒烟
node tests/golden-local.mjs --json docs/test/golden-local.json        # 真实文件的不变量
node tests/ui-smoke.mjs --audit --audit-script <审计脚本路径> --fixture  # 设计规范审计（审计脚本不在本仓库里）
node tests/shell-smoke.mjs                                            # App 外壳自检：在自己的窗口（WebKit）里跑页面检查；加 --installed 测已安装的那份
```

界面冒烟和审计需要本机装有 Google Chrome，截图与报告写到 `docs/test/`，这个目录不入库。
`--fixture` 的界面冒烟和外壳自检读的是隔离出来的数据目录，里面只有合成会话，截图可以公开；
不带 `--fixture` 的那几条读的是本机真实的 `~/.zcode/cli`，截图里是你自己的会话，不要提交。

测试用的是无头 Chrome（独立的用户目录，不碰平时用的那份），但系统照样把它登记成「正在运行的 Google Chrome」：
**测试还在跑的时候点程序坞里的 Chrome，可能只是切到一个没有窗口的进程（只出菜单栏）**，等测试跑完再点就正常了。
脚本每次开跑前会清扫上次留下的测试进程，结束时（包括出错、被中断）也会收干净。跑完可以这样复核：

```sh
pgrep -fl "tests/.tmp/chrome-profile" || echo 没有残留
```

外壳自检先要有构建好的 App（`script/build-app.sh`）。它经系统启动 App，窗口会跳到前台十几秒。跑的时候屏幕要亮着、没锁定：
否则页面被判为不可见，动画不会推进，脚本会把依赖动画的那条检查标成「跳过」，这时截图里按钮的颜色不能当真。
页面内自检脚本统一用 `.mjs` 命名：部分透明加密环境里 `.js` 落盘即密文，App 进程读不到明文。

## 许可证

[MIT](LICENSE)

## English

**Unofficial** local viewer for the full model I/O traces ZCode writes to `~/.zcode/cli/rollout/model-io-*.jsonl`:
every request and response of every call, including tool calls, headers, tool definitions and the raw request body.
Read-only and offline. Ships as a macOS app (Apple silicon and Intel, macOS 13+) and as a command-line launcher
(`python3 script/serve.py`). The UI is currently Chinese-only. Released under the MIT License.

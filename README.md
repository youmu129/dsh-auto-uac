# dsh-auto-uac

DSH 插件：为 Windows 提供「一次 UAC 确认、后续免弹窗」的管理员命令执行能力。开启权限开关时经一次 UAC 启动提权 broker，开启期间 `admin_pwsh` 工具以管理员权限执行 PowerShell 命令，用法与内置 `pwsh` 工具一致。

## 功能

- `admin_pwsh` 工具：参数与 `pwsh` 一致（`description` / `command` / `workdir` / `timeoutMs` / `run_in_background`），命令经提权 broker 以管理员执行；前台超时转后台 job、后台 job 读取 / 停止、退出码标记等语义对齐 `pwsh`。不含 `sandbox_permissions` / `justification`（broker 执行不受 DSH 文件沙箱约束）。
- 权限开关：**会话级隔离、默认关闭**。输入框工具行（沙盒权限选择器旁）的紧凑「管理员」按钮只作用于当前会话，开启态悬停提示含风险须知。开启时弹一次 UAC，开启期间免 UAC；等待 UAC 时可再次点击取消。
- 提权请求：会话开关关闭时 `admin_pwsh` 走标准审批审查（与常规命令权限审查同一通道），审批卡提供「提权一次 / 本会话开启 / 拒绝」。「提权一次」不改变开关状态，命令结束后若无其他会话需要则回收 broker；「本会话开启」等同打开该会话开关。
- 提权 broker（`broker.js`，零依赖 Node）：仅监听 `127.0.0.1` 随机端口 + Bearer token；心跳绑定 DSH 宿主进程（宿主退出或心跳超时自动退出并清理子进程）；命令审计日志。
- 只读会话（read-only preset）拒绝 `admin_pwsh`；会话开关不跨重启持久化（重启后默认关闭），避免意外 UAC 弹窗。broker 在「任一会话开关开启或仍有一次性提权命令在运行」期间存活，需求清零即停止。

## 安全边界（务必阅读）

broker 运行期间是一个本地提权端点：**同用户的任何进程**（含恶意进程）都能绕过 DSH 审查直接调用它。token 与 loopback 绑定只防其他用户，不防同用户进程。因此：

- 默认关闭；仅在需要管理员操作时开启，用完即关。
- 开启期间 `admin_pwsh` 的每次调用仍经过会话权限管线（Auto review 模式下逐调用审查）。
- broker 不做命令白名单（与 `pwsh` 用法一致是显式需求）；风险与 gsudo 凭据缓存同级，详见工作台调研报告 `docs/research/dsh-auto-review-uac.md`。

## 状态

- 0.1.0：首版实现（broker + 工具 + 开关 UI），已安装并实测通过（一次 UAC、High 完整性、重复调用免 UAC）。

## 开发

- 纯 ESM JavaScript，无运行时依赖；宿主半 `index.js`、客户端半 `client.js`、broker `broker.js`、纯渲染函数 `render.js`。
- 测试：`node --test test/`（broker 协议测试以非提权方式直接驱动 broker.js）。
- 安装：DSH Plugins → Add plugin 选择本目录，或 `plugin_manager install_bundle`。

凭证纪律：broker token 为每次启动随机生成，仅存于用户本地运行目录（`%LOCALAPPDATA%\dsh-auto-uac\`），不入库、不写入日志与文档。

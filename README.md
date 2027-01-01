# dsh-auto-uac

DSH 插件「自动 UAC 提权」：`admin_pwsh` 工具以管理员权限执行 PowerShell，用法与内置 `pwsh` 一致；一次 UAC 确认、后续免弹窗，提权按会话隔离。

## 功能

- `admin_pwsh`：参数与结果语义对齐 `pwsh`（前台超时转后台 job、退出码标记等）；不含 `sandbox_permissions` / `justification`。
- 会话级开关：输入框工具行的「管理员」按钮只作用当前会话，默认关闭，不跨重启持久化。
- 审批提权：开关关闭时 `admin_pwsh` 走标准审批审查，可选「提权一次 / 本会话开启 / 拒绝」；「提权一次」不改变开关。
- 自动回收：broker 在任一会话开启或一次性提权命令在跑期间存活，需求清零即停止；只读会话拒绝 `admin_pwsh`。

## 安装

```powershell
dsh plugin --profile web add https://github.com/youmu129/dsh-auto-uac
```

或本地目录安装：`dsh plugin --profile <name> add <本目录绝对路径>`。安装后重启 profile；纯 ESM JavaScript、零依赖，无需构建。

## 用法

1. 开启：点输入框工具行的「管理员」按钮，确认一次 UAC 弹窗（等待时再点可取消）；或保持开关关闭，agent 调用 `admin_pwsh` 时在审批卡选「提权一次」或「本会话开启」。
2. 执行：像 `pwsh` 一样使用 `admin_pwsh`（`description` / `command` 必填，`workdir` / `timeoutMs` / `run_in_background` 可选）。
3. 关闭：用完再点「管理员」按钮，broker 立即停止。

安全边界与实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。
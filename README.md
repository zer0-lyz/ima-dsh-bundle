# IMA 知识库连接面板

DeepSeek Harness 插件：配置 IMA MCP 连接，在侧栏浏览自建、共享和订阅知识库，并为当前对话选择查询范围。配套 `ima-knowledge-rag` 技能指导查询和引用核验。

## 功能与限制

- 按对话保存选择；支持多选、分组全选和全选。未勾选时由助手根据问题选择合适的库；已勾选时仅查询所选库。
- 查询工具需要识别当前对话；识别或存储失败时不会使用其他对话的选择。
- 知识库问答需要明确的问答 ID；历史选择若无法核验 ID 来源，需要重新勾选。连接状态显示工具可见，不保证认证有效或可读取资料。
- IMA 服务生成的回答不是原文。请根据实际返回的引用片段核对重要结论；订阅库文件可能无法通过接口获取，需在 IMA 客户端按权限查看。
- 多库查询进度及各库状态由助手在对话中报告，并非面板里的实时进度条。
- 面板随 DSH 侧栏宽度自适应，没有固定像素宽度上限。
- 已保存配置可点「解除全部配置」一次重新开始：删除插件创建的 `ima-plugin` 连接、已保存的 API Key / Cookie、本地草稿及登录页打开标记；不会退出浏览器里的 IMA 账号。连接冲突时会刷新后重试，解除失败会报错并保留现有配置；某些凭据仍可能由 DSH 或连接器服务端保留，插件只清除自己保存的草稿和连接。

## 安装

在 DeepSeek Harness 的「添加插件」中输入 npm 包名 `ima-dsh-bundle`（需要特定版本时写 `ima-dsh-bundle@版本号`），国内网络可选择镜像安装源。也可以添加本插件目录、`.tgz` 包或 GitHub 仓库。插件需要 `package.json` 中 `engines.dsh` 声明的兼容版本；安装后验证面板、连接及问答是否正常。账户凭据需由使用者自行准备；连接所需的 IMA MCP 服务端已随插件包附带（`bridge/server.mjs`），无需另行安装。

### 配套技能

仓库包含独立技能 `skills/ima-knowledge-rag/SKILL.md`。插件启动时会把它注册为运行时技能，装好插件后即可在对话中使用 `ima-knowledge-rag`，无需额外安装。若希望把它落盘到本机 DSH 技能目录（便于离线或在其他环境使用），可在本仓库目录执行：

```bash
node scripts/install-skill.mjs
```

默认遇到已有技能会跳过；使用 `--force` 会覆盖同名技能，请先确认需要覆盖。同名运行时技能与已落盘技能并存时，项目/用户目录中的技能优先于运行时注册。

## 配置与使用

1. 打开「IMA 知识库」面板。若已有可用 IMA MCP 连接，优先使用已有连接，不要重复创建。
2. 如需配置，按面板指引填入 API Key；Client ID 会自动从本机配置读取，服务端路径使用插件自带的桥接。IMA 登录页优先在 DSH 右侧内置浏览器打开，并从那里完成授权；获取 API Key 的开放平台页面可能唤起 IMA 桌面客户端，所以保留在系统默认浏览器打开。无桥时可展开面板的手动操作。填到一半可以先点「保存草稿」记到本机后台，重开面板自动填回（草稿存于本机 DSH 状态目录，含凭据，请勿外传）。不要将 API Key、Cookie 或登录状态发送给他人或提交到仓库。
3. 在知识库列表勾选需要查询的库，然后回到当前对话提问；无需勾选时也可直接提问，由助手说明自动选择的范围。
4. 用户可在 IMA 客户端按权限查看引用资料；原文不可用时应明确说明，不能将生成摘要冒充已核实原文。

选择与配置草稿保存在当前 `DSH_HOME`（未设置时仍为 `~/.dsh`）下；`IMA_GUIDE_STATE_DIR` 可显式覆盖。独立 DSH home 不会读取、迁移或清理默认 home 的旧记录；如需迁移旧草稿或选择，请在确认账号及目标环境后重新填写或勾选。状态文件不应纳入公开仓库。更新插件后，Host 端和客户端的生效方式取决于当前 DSH 运行环境；如界面与后台不一致，请刷新并重新检查选择。

### 内置桥接说明

`bridge/server.mjs` 基于 [qqpp13465/ima-mcp-server](https://github.com/qqpp13465/ima-mcp-server) v4.2.1（MIT，许可文本见 `bridge/LICENSE`）。为让插件包零额外依赖即可运行，随包版本做了两处精简：MCP SDK 换成 `bridge/vendor/` 里的最小实现（仅 initialize/ping、tools/list、tools/call）；可选的 `xlsx` 依赖未随包附带，引用记录里的 Excel 附件预览会跳过并给出提示，其余工具不受影响。高级用户仍可通过环境变量 `IMA_SERVER_PATH` 指向其他桥接副本。

## 验证

```bash
npm test
```

自动化测试不能替代真实账户登录、不同对话间切换和订阅权限验证。浏览器桥、IMA 上游接口或用户授权状态变化均可能影响使用。

### 授权与问答故障排查

- 授权时会同时读取本地账号字段（`IMA-UID` / `IMA-TOKEN`）与页面请求头里的环境字段（如 `IMA-GUID` / `PLATFORM`）。只复制本地存储里的账号字段不足以建立 RAG 会话；面板会拒绝这种不完整的 Cookie。
- 若出现 Token 刷新失败、`init_session` 返回 41，或问答返回 200 但内容为空/登录过期提示：在面板点「解除全部配置」，重新在内置浏览器登录 IMA，点「从内置浏览器完成授权」，再保存连接。只刷新旧 Token 未必能补齐缺失的环境字段。
- 桥接会在发起问答前检查登录信息，并区分完整的正常回答、登录失败与上游空响应；不会再对空响应返回成功。诊断日志不输出 Cookie、Token 或 API Key。

#### 维护者发布

`package.json` 的 `publishConfig` 指向 npm 官方公共仓库。GitHub、npm 和社区市场必须使用同一份已验收的 tarball，禁止仅通过开发目录链接判断发布成功。

```bash
npm test
npm run verify:pack -- --out-dir ../ima-release
```

验证命令执行实际 `npm pack`、归档文件及相对模块引用检查、JS 语法检查、隔离环境的插件模拟注册与 MCP 握手；生成三个内容完全相同的候选资产：

- `ima-dsh-bundle-<版本>.tgz`：用于 npm 发布及直接下载。
- `local-ima-dsh-bundle-<版本>.tgz`：保留旧市场安装命名。
- `local-ima-dsh-bundle.tgz`：固定文件名，供市场 `releases/latest/download` 自动检测。

发布前核对版本、测试记录、归档 SHA-256。使用已验证的 tarball 进行 `npm publish ../ima-release/ima-dsh-bundle-<版本>.tgz --access public`；在 GitHub 对应正式版本上传三个相同资产；市场目录的 `tarball` 设置为 `https://github.com/zer0-lyz/ima-dsh-bundle/releases/latest/download/local-ima-dsh-bundle.tgz`。固定地址只在目标 release 已发布且下载验证通过后切换；不得指向尚不存在的资产。

发布后从 npm 和 GitHub 重新下载，并核对版本、各自 digest/完整包及市场实际目录；旧市场固定版本安装若使用同仓库、同系列 `local-` 文件名，可在支持 release 更新的客户端检测新版本。直接安装不同命名资产的旧用户须先核对记录的来源，不应一律重装。真实客户端升级、登录、两会话知识库隔离、答案与可打开引用仍需另行验收。不要将 npm Token、`.npmrc` 或 IMA 凭据提交至仓库。

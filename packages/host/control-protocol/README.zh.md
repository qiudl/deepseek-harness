---
description: "Desktop 与 DSH Host 身份协商和控制错误所用的严格规范化线协议。"
kind: "package-reference"
---

# dsh-host-control-protocol

[English](README.md) | 中文

## 概述

这个零 I/O 库拥有 Desktop Broker 与唯一 DSH Host Supervisor 共享的本地控制线协议。版本 1 从带签名的 `host.inspect` 挑战交换开始，并包含账号与本地专用 Profile 操作、lease 与迁移导出载荷。后续操作必须保留本包的规范 JSON-Lines 信封、品牌化身份、有界帧和脱敏错误词汇。

该传输不是 JSON-RPC。畸形行是必须关闭连接的协议违规，不能被忽略后继续读取。带签名的 `host.inspect` 结果包含每次 Host authority 进程启动时生成的 `boot_nonce`；同一进程内重新连接保持不变。

## 目录

- [线协议约定](#wire-contract)
- [挑战认证](#challenge-authentication)
- [API](#api)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

<a id="wire-contract"></a>

## 线协议约定

- 每帧恰好一个 UTF-8 JSON 对象和一个结尾 LF；拒绝 CRLF、多行、重复或乱序键、未知字段、非规范数字和尾随数据。
- JSON 对象最多 65,536 个 UTF-8 字节，不含 LF。传输层必须在缓冲时执行同一上限；字符串编解码器无法收回调用方已经累积的字节。
- UUID 使用小写 RFC 变体；nonce 与 Ed25519 材料使用规范无填充 base64url；SHA-256 摘要使用小写十六进制。
- capability 是排序、去重的点分 token，且必须包含 `host.inspect`；未协商方法显式拒绝。
- 错误只暴露稳定 code、是否可重试和 correlation id；异常文本和本地路径不得进入帧。

`profile.ensure` 仅在携带 Account access token 且没有调用方提供的绑定作用域时接受 `slark_expected`。该字段要求准确的当前用户、环境、Profile、设备、设备密钥及代际；Host 从已签名的 Slark 令牌校验作用域。旧 Account 载荷保留原有字段集。

`profile.workbench_session_source` 接受当前认证连接持有的来源 Profile 签名选择器和目标账号绑定。响应仅包含 `source_fingerprint`，这是限于这对绑定的不透明摘要。Host 具备用于工作台预览的只读 Session 来源时才公布此方法。

`profile.workbench_session_preview` 使用相同授权和独立公布的能力，返回来源指纹、已归属 Session、可见消息和正文的有界汇总计数，以及需要附件或暂不支持的界面处理的数量。响应不包含 Session ID、提示词、标题、路径或原始内容。

`profile.workbench_portable_settings` 使用同一对绑定，返回所选偏好及其 `source_fingerprint`。响应接受内置语言和主题值，以及限定范围的整数字号。未出现的字段表示没有明确保存的便携覆盖值。签名握手为此方法公布独立能力。

`profile.workbench_plugin_state` 使用同一对绑定，签名握手为其公布独立能力。响应包含包名、固定版本、npm 或随包来源类型、可选启用偏好、不可用项计数和来源指纹。各项按包名字典序排列，每个包名最多出现一次。安装路径和私有依赖地址留在设备上。

`profile.workbench_skill_source` 使用同一对签名来源与账号绑定。列表返回本机 Skill ID、Markdown 摘要、调用设置和资源文件存在状态。读取正文时提交已预览的 ID 和摘要，返回一份采用规范 base64url 编码的 Markdown，最多 32 KiB。签名握手公布该方法的独立能力。

`profile.workbench_skill_resources` 要求提交所选 Skill ID 和 Markdown 摘要。资源清单返回相对文件路径、字节数、内容摘要及不可用项计数。分块读取提交清单中的路径、摘要及字节偏移，响应为最多 32 KiB 的规范 base64url。签名握手为资源读取公布独立能力，客户端可识别仅支持 Markdown 的 Host。

协商后的 `profile.extensions` 方法携带 Main 持有的租约，以及清单、准备、提交、状态或取消命令。准备载荷上限为 32,768 个 UTF-8 字节；结果仅包含计划、有界元数据或持久回执状态。插件继续执行的操作类型必须为字面字符串 `install`、`update` 或 `remove`；数组和对象直接拒绝，不做强制转换。种类支持由 Host 执行器决定，能够解析某种类不代表安装能力可用。 技能清单可包含布尔字段 `skill_archives`；缺失时调用方不能认定支持资源包。资源包计划在同一载荷上限内携带 URL 和摘要元数据，不携带 ZIP 字节。

`profile.remote_session` 把封闭的 Session 与审批命令集合绑定到 Main 持有的一个视图租约。每条命令另带一个 UUID 幂等键；命令不能选择 HTTP 路径、Profile 根目录、凭据、cookie、启动 token 或任意方法。提示文本、标识符、标题、等待间隔、游标、JSON 深度、节点数、字符串和完整帧均有上限。能够解码该方法不代表功能可用；Host 只有在安装受租约授权的 worker 执行器后才能发布对应 capability。

`profile.remote_session.control_lease` capability 增加精确的 `control.status`、`control.acquire`、`control.renew` 和 `control.release` 命令。选定 Profile 签发进程 generation 和按 Session 递增的 epoch；每次远端 Session 修改及审批答复都携带该证明。Profile 在调用业务代码前拒绝过期或缺失的证明，已获准的写入执行期间不允许接管。Profile 重启会更换 generation，使旧证明失效。

`profile.remote_ui_read` 将启动、资源、Session 和六种精确的启动元数据读取绑定到同一有效视图租约。`cotTranslation/limits` 读取翻译偏好、可用提供方和文本上限，不授予翻译执行或设置写入。启动读取及无参数元数据读取要求空 `args`；`credentials/describe` 最多接受 64 个校验过的引用，只返回状态，不返回密钥值。`asset/read` 只接受插件 URL 和字节偏移；`asset/describe` 只接受最长 4096 字符的插件 URL，返回 SHA-256 和长度。Host worker 只为当前启动项列出的 URL 返回分块或摘要。请求不能指定 Profile 路径、cookie、worker token、任意 URL 或可修改状态的 Gateway 方法。每个结果仍受 64 KiB 控制帧限制。Host 仅在安装 worker 执行器后发布此 capability。 `session/collaborationSources` 只接受 `{ request: { sessionId, cursor? } }`；游标为不可变的 SHA-256 快照摘要。所属 worker 每次控制读取返回一条完整原消息，JSON 最多60 KiB；继续读取使用该消息摘要，不截断正文。

原生终端只读操作限于原有 `terminal/environment`、`terminal/shells` 和 `terminal/list`，且必须提供准确的 Session 身份。终端修改操作使用 Session 控制权证明。私有 `terminal/stream` 路由只消费在该证明下为 `follow` 或 `retain` 签发的一次性票据；每次轮询继续检查视图租约，Profile 在流期间重新核验 Session 控制权。

`profile.remote_ui_read.bot_chat` 单独发布固定的 `bot/chat` 读取能力。精确参数 `{ botId: string | null }` 选择已有 Bot 或团队的第一个 Main Bot。响应仅包含团队 revision、默认 Bot 身份，以及所选 Bot 的公开身份和当前私聊 Session ID；提供者不可用与 Bot 不存在保持不同语义。读取不初始化团队、不创建 Session，也不授予 prompt 权限。消费方同时要求已签名的 Host capability 和本地 SDK 的 `remoteUiBotChatSupported` 标志。

`profile.remote_session.bot_chat` 单独发布 `bot.chat.send` 和 `bot.chat.receipt`。二者将已有 Bot、预期私聊分段、稳定 submission UUID 与至多 16 KiB 的规范化文本绑定。发送持有既有 Session 控制权并调用显式启用的 Bot 提供者，保留能力准备与 prompt 语义。回执与原 Session 日志对应；unobserved 不代表可安全重试。提供者缺失仍返回 null。消费方同时要求已签名 capability 和 SDK 的 remoteBotChatSupported 标志；旧或自定义 worker 不隐式继承支持。

`profile.remote_session.bot_room` 独立发布固定的 `bot.room.send` 和 `bot.room.receipt` 命令。精确请求绑定已有用户群、稳定 submission UUID 和至多 16 KiB 的文本。发送要求群 Session 控制权凭据；回执关联原群 Session 事件，不暴露输入内容。旧 worker 或 SDK 不继承该能力。群成员和设置需要独立命令。

`profile.remote_ui_read.bot_rooms` 单独发布 `bot/rooms`。请求仅包含已有群游标和 1–100 的页大小；响应包含修订号、按序排列的群 ID、显示名称、Bot 数量、置顶与隐藏标记，以及下一页游标。Host 拒绝多余字段、插件私有数据、无效 ID 和游标不匹配。已签名的能力声明与本地 SDK 标志必须同时存在。

`profile.remote_ui_read.bot_room_history` 单独发布 `bot/room-history`。请求仅包含群 ID、序号游标和 1–20 的页大小。响应包含修订号、已保留序号窗口、裁剪标记以及带真实作者身份的展示用消息字段。严格解析拒绝多余字段、被替换的群、无效作者和乱序消息。已签名的能力声明与本地 SDK 标志必须同时存在。

`profile.remote_ui_read.bot_memory` 单独发布已有 Bot 的 `bot/memory` 读取。精确参数包含 Bot 身份、稳定页游标、1–20 的页大小，以及是否启动摘要。插件仅返回有界的条目字段、摘要状态和范围用量；每页小于 60 KiB，以适配 64 KiB Host 控制帧。记忆摘要指纹变化会使游标过期。提供者缺失、记忆关闭与 Bot 不存在保持不同语义。此读取不授予记忆写入；消费方同时要求已签名的能力声明和本地 SDK 标志。

`profile.remote_ui_read.bot_room_memory` 单独发布已有群的 `bot/room-memory` 读取。它使用精确群选择器和相同上限的稳定分页游标，回包只暴露群记忆条目与群用量。Bot 记忆能力不授予群记忆读取权限。

`profile.remote_ui_read.bot_schedules` 单独发布当前 Profile 的 `bot/schedules` 定时任务读取。精确游标和 1–20 页长返回有界的 Bot/群归属、时间规则、状态与最近投递；Bot 在群内创建的任务同时保留两种身份。目录变更会使旧游标失效；Automation tasks 关闭时返回明确的不可用页。读取不授予创建或删除权限。

`profile.remote_ui_asset_gzip` 单独声明 `asset/read-gzip-chunk` 能力。请求接受精确插件 URL 和压缩字节偏移，返回 `{ bytes, total, uncompressedBytes, encoding: 'gzip' }`。worker 对当前缓存项中的完整已授权资源执行一次 gzip 压缩；并发缓存读取共享该压缩操作。每个响应最多携带 24 KiB 压缩字节，以 base64url 编码。原始资源仍限制为 8 MiB，压缩资源限制为 8 MiB 加 64 KiB，完整控制帧仍限制为 64 KiB。每次读取重新检查当前注入表和有效租约；取消或 worker 关闭后不得返回迟到响应。消费方先组装，再有界解压，并根据 `asset/describe` 核验原始字节。不声明该能力的 Host 保留原始读取路径。

`session/collaborationSources` 的远程 UI 请求还支持使用精确的 `snapshotDigest` 替代 `cursor`。摘要必须为 64 位小写十六进制字符串，同时携带两个字段时拒绝。所属 Session 的读取在现有控制帧预算内返回完整原消息。

`session/collaborationMembership` 在同一视图租约上接受 1 至 50 组准确的工作区与会话身份。Profile 核对当前归属并按原顺序返回归属、置顶布尔值；格式错误、重复或超限的批次在 Gateway 调用前拒绝。Host 用这项私有读取裁剪云端协同索引，随后才向远端浏览器展示。

`profile.remote_ui_stream` 将一个 `session/follow` 游标绑定到同一有效视图租约和 Host 连接。打开操作只接受经过校验的 Session 或子代理地址，以及有上限的可选跟随参数。`turnWindow` 保留原生历史分页：`minMessages` 必须为正安全整数且不超过 `maxMessages`（省略时为 50），`minTurns` 必须为正安全整数。轮询立即返回空闲、最多 16 KiB 的 base64url 分块或不含细节的终止状态；关闭操作会取消 worker 读取。Host 每个游标最多缓存一个 512 KiB 事件，每条连接最多保留八个游标。每条命令都重新校验租约；租约撤销后的下一次请求或连接断开会关闭相关游标。该方法不提供通用 Gateway 流，也不暴露 worker 令牌。 只有声明 `profile.remote_ui_stream.item_chunks` 的 Host 才接受 `session/follow` 打开命令上的 `item_chunks: true`。消费方还必须检查本机客户端 SDK 标志 `remoteUiItemChunksSupported`。此时 worker 在现有传输限制之前，把最多 8 MiB 的完整历史项编码为压缩或原始字节分片；未协商的请求保留原事件上限。每个游标仍最多缓存一个 512 KiB 传输项，每次轮询仍执行相同的 owner 与租约校验。

`profile.model_claim_inventory` 携带 Main 持有的 Account 视图租约，返回来源摘要、最多 128 个互不重复的提供方候选、凭据是否存在、共享引用标志及无法映射记录的数量。编解码器拒绝凭据值、引用名、路径和额外字段。该只读盘点不是认领确认，也不授予凭据迁移权限。

`profile.model_claim_confirm` 针对一个凭据存在的候选项，重新校验 Account 租约和新鲜的来源摘要。它返回只在当前 Host 连接有效、60 秒内只能使用一次的确认授权。`profile.model_claim_apply` 消费该授权，并在认领事务中重新校验 Account 视图。两种结果都不包含凭据值或路径。写入失败或中断时使用独立的同账号恢复方法。

`profile.model_claim_retry` 使用与恢复相同的新鲜 Account 与保管库证明，并提交现有回执中的准确候选项、操作号和来源摘要。Host 在恢复事务前校验账本中的归属。只有在声明旧来源静止时才开放重试；状态查询与原文件恢复不需要该声明。

`profile.model_claim_recovery_inventory` 使用同一证明，但不要求候选项 ID。它最多返回 128 条属于已验证账号的脱敏回执，覆盖未完成认领和 Profile 标记尚未清除的操作。查询不启动 worker，也不授权新认领。

<a id="challenge-authentication"></a>

## 挑战认证

`profile.skillhub_binding` 使用独立签名域 `SLARK-SKILLHUB-DSH-PROFILE-BINDING/v1` 为一个 Host 本地 Profile 选择器签署 Slark 挑战。固定顺序 JSON 精确绑定 Slark 用户、Computer、Host 安装、本地 Profile、绑定代次和挑战 UUID。Host 根据当前本地 Profile 授权核验选择器；Desktop broker 提供 Slark 用户和 Computer 坐标。Slark 必须再与已认证 daemon 和数据库一次性挑战核对，才能建立 SkillHub 目标绑定。此签名本身不授予安装或执行权限。

`profile.skillhub_bot_message_actor` 只接受由 Slark 解析的私聊消息、工具调用、Person 权威、策略和请求摘要字段，并要求当前连接持有对应的 Profile selector。Host 补入自己的安装、本地 Profile、绑定代次、密钥身份、token 和有界时间，再用该安装密钥签发紧凑 EdDSA JWS；客户端返回前会复核原始输入和已检查的 Host 密钥。该证明本身不授予 SkillHub 权限，Slark 消费前仍须核验当前 Person、Host/Profile 和项目权威。

`profile.skillhub_package_chunk` 每个规范控制帧最多传输同一固定 ZIP 的 32 KiB。每片重复 Profile 选择器、包计划、总字节数和下一偏移；Host 每次重查当前连接的 Profile 授权，拒绝坐标变化、片段缺口和超限片段。最后的确认只表示完整包已在该 Profile 私有存储中完成验证和准备，不表示已激活、加载或授权。Slark 在单独提交前仍须重查来源和目标权限。

`profile.skillhub_package` 使用固定的 Profile 选择器、绑定代次和预期包 revision 激活已准备的操作，也可读取当前包回执。两种操作均要求当前连接拥有 Profile 授权，并携带调用方提供的挑战 UUID。Host 验证已准备文件并比较 revision 后才替换版本指针；回执在 `SLARK-SKILLHUB-DSH-PACKAGE-RECEIPT/v1` 签名域下绑定该挑战、Host 安装、Profile、公钥、操作、版本和新 revision。当前结果为空表示没有已激活的包。`readiness: prepared` 只证明存储激活；运行时加载需要独立证据，Slark 激活前仍须重查自身的当前来源和目标授权。

`profile.skillhub_package_snapshot` 按完整 Host 签名回执读取不可变的已激活 operation，而不跟随 current 指针。每次请求都重复当前 Profile 选择器、签名回执、精确的 manifest 或文件目标及字节偏移。偏移零会在已认证连接下验证并捕获该对象；后续请求重新检查 Profile 授权与回执签名，并且只接受下一偏移或同一分片重试。每个响应最多携带 32 KiB，并重复 operation 与 manifest 身份。非法路径、被修改的回执、过期授权、偏移缺口、竞争绑定和响应连续性不一致均关闭失败。该只读能力只传输包字节，不授权执行，也不证明运行时已加载这些字节。

`profile.skillhub_execution_receipt` 接收一份 daemon 观测到的沙箱结果及完整的已签名激活回执。Host 重新检查当前 Profile 授权、验证激活签名和固定包文件、派生全部 Host 与包身份字段，再在 `SLARK-DSH-PROFILE-EXECUTION-RECEIPT/v1` 域下签署完整执行事实。该签名记录已认证 Main daemon 在执行后报告的内容，并不表示 Host 自身是沙箱执行器。Slark 仍须在结算前绑定 effect、Work 权限、Computer 授权和已准备容器。

`profile.skillhub_clock_witness` 要求单独声明的 capability 和当前连接自己的 Profile selector。每次请求绑定 Profile ID、绑定代次、Host 密钥指纹和锚 UUID。命令读取见证，或对精确 revision/digest 执行 compare-and-set；初始化要求 revision 为零，更新要求旧 revision 加一。结果重复锚 ID，返回当前值，读取的 `applied` 为 null，CAS 则返回布尔判定。见证独立于 daemon checkpoint 文件，换连接后仍保留，Host authority 重启后丢失；丢失后必须在线恢复，不能从缓存静默初始化。它不授予资产或 effect 权限。

`profile.skillhub_clock_v2` 是独立声明的 Host 签发锚协议。`issue` 必须标明 `asset` 或 `work` 用途，并提供 `active_asset_anchor_id`：签发资产锚时为 null，签发 Work 锚时为当前选中资产锚的 UUID。它返回新锚 UUID、32 字节 base64url epoch 和一次性票据；票据按 Host 单调时间在 30 秒后过期。首次 revision-zero CAS 必须匹配票据、Profile 范围和 epoch。`epoch` 供离线权限检查读取当前代次；`witness` 仅在该代次读取或推进锚，请求始终携带 epoch 和可为 null 的票据。初始化锚达到 4,096 个后，下一次签发会轮换 epoch 并清空 V2 记录，使旧锚和待用票据失效。如果本次签发 Work，Host 只在新代次保留选中的资产见证；调用方必须在线刷新资产权限后才能登记该 Work。Work 签发会将原代次保留 30 秒，覆盖 Work 许可的最长有效窗口；保留期内达到容量时，签发返回 `busy`，不在仍可能执行 Work 时轮换。待用票据也限制为 4,096 个，满额期间签发返回 `busy`。旧 V1 独立保留满额拒绝行为。调用方必须把当前 epoch 纳入权限，并在轮换后拒绝旧离线工作；仅有该 Host 能力不会启用 V2 离线工作。

`profile.workspace_model_selection` 接受已验证的 Account 绑定、工作区注册表 UUID 和 Session id。精确响应包含这些身份、provider/model（各最多 256 UTF-8 字节），以及可选 reasoning effort（最多 128 字节）。调用方指定的模型、Profile 路径和额外响应字段均被拒绝。结果只是只读选择，不是可执行适配器快照或 Source 凭据；Host 必须发布已安装执行器的能力才可调用。

`profile.collaboration_registration` 在核验同一连接的 Account 绑定后，签署服务器登记请求/challenge ID、规范 nonce、有效期、HTTPS audience、environment UUID 和 Account issuer/subject。证明包含安装 UUID/公钥及当前 Host instance/process nonce。Ed25519 签名正文是 UTF-8 域 `dsh-collaboration-host-registration/v2`、NUL 与固定顺序 JSON 元组，不包含签名本身。解析器冻结精确字段并拒绝凭据。挑战须仍有效，且在五分钟内过期。服务器须另行信任安装公钥、持久保存并消费挑战、提交登记回执；此签名不授权 Source 或任务。

`profile.bot_identity` 从当前 Account Profile 的私有插件服务读取一个准确的 Bot ID。响应仅包含缺失状态，或 Bot ID、派生的发言者引用和有界显示名。调用方不能选择 Profile 路径、私聊或插件房间。此读取不授予群成员资格、投递或分身代理权限。

Bot/Session 坐标解析器只接受有界的精确 `bot_id`、`session_id`；响应可显式表示缺失。Profile 本地 producer 必须核实存活 Session 属于该 Bot。坐标不包含账号、项目、来源正文或执行权限。

`profile.bot_identity_v2` 单独返回该公开身份及当前认证 Host 的本地 `host_profile_id`，调用方不能提供此字段。原方法保持三字段响应；两种方法均不授予配对、记忆或设备权限。

`profile.bot_session_identity` 使用原认证 Account 范围及精确 `bot_id`/`session_id` 选择值。独立响应仅添加父进程选定的 `host_profile_id`，或返回 null。未知字段和调用方指定的 Profile 均被拒绝；私有 producer 仍保持两字段协议。该观察不授予来源正文、项目归属、记忆或执行权限。

`profile.twin_binding` 接受完整、固定方向顺序的双向留存 offer，以及独立的 Cloud 目的限定许可，其有效期最多 30 秒。两方向必须对应同一本人、项目、分身与实际 DSH Bot；Host 重算 consent、scope 和父摘要，再核验当前 Account 与本地 Bot。结果仅为原始持久 `acknowledged` 事实，或回执查询的 `missing`，不返回 active 绑定，也不授予记忆、群或设备执行权。Directive 与 Ack 使用独立的规范数组签名域；持久 Ack 摘要还覆盖其原始签名。

`profile.native_room_retirement` 独立绑定完整原 join/leave 命令及各自不同的请求 ID，要求同一 room/member/cycle。其 `native_room_retirement` proof 只在独立签名域内签署 durable left，序号0也合法。不可用或受理结果未知都不能证明已关闭。绑定选择值只是回显上下文，调用方仍须核验 Cloud 清理授权。

`profile.native_room_preparation` 是独立能力，每次请求只执行 `prepare_source`、`attest_source` 或 `attest_activation` 中的一个阶段。完整 JSON 帧最多为 49,152 个 UTF-8 字节。target 将原 Computer、绑定代次、Profile、Bot、房间、工作区和成员摘要绑定到最多有效 60 秒的 nonce。成功 proof 在 `dsh-native-room-preparation/v1` 域内签署实际参与和原 Source，同时包含原 native-room、Source-authority 或 input-fence 的独立签名凭据。客户端用当前安装公钥验证两层签名。嵌套 challenge 保留原 Account、audience 和到期检查。明确未就绪状态不含 proof，不证明缺失或就绪。[字段解析器和固定元组](src/native-room-preparation.ts) 定义准确编码。Cloud 调用方提交前仍须重新核验当前绑定和群授权。

`profile.native_room` 在当前 Account Profile 下只接收一个已有 DS Bot 房间 ID。Host 用安装密钥签署插件核实的房间 ID、独立桥接 Source、Account 绑定、安装与进程身份及签发时间；客户端验证签名，拒绝过期或错配响应。多余字段或与房间 Session 相同的 Source Session 均被拒绝。桥接 Source 用于 Slark 注册，不会把房间 Session 变成 Slark 协作 Session。

`profile.native_room_operation` 为同一 Account Profile 传递一条私有的 `join`、`messages`、`turns`、`ack` 或 `leave` 命令。响应重复准确的房间与操作范围。消息和轮次每页最多三条，每条消息正文最多占用 16,000 个 JSON 编码的 UTF-8 字节，以适配 64 KiB 控制帧。读取轮次本身不会执行工作或授予 Slark 群成员资格。Host 使用安装密钥签署每个 `turns` 页面，将房间、群、成员周期、游标、选中的轮次 ID、顺序与当前 Account/Host 身份绑定。受理轮次前必须验证此断言。

`HostBotGroupCommand` 和 `HostBotGroupResponse` 校验 Profile worker 私有 Bot 群投递、回执、单条结果补读、结果确认及成员周期撤权。命令把投递或结果绑定到群 UUID、准确的 Bot ID 和成员周期；投递还包含消息序号、载荷摘要及最多 16,000 字符的正文。结果分页每次至多返回一条有界结果及稳定序号游标。响应必须匹配请求作用域，投递响应还须匹配摘要。worker 路由要求私有令牌；这些类型本身不授予 Slark 群权限。

`profile.bot_group_deliver` 仅接受投递命令和短时 Slark 签名凭据。Host 启动时固定 Desktop 签名环境配置中的公钥环，请求不能替换。Host 核验当前 Account 和安装身份、准确的投递与摘要，并向 Slark 实时确认成员资格后，才转发到当前 Profile worker。未固定公钥环时不公布该能力。其他私有 Bot 群命令尚无公开控制方法。

`profile.workspace_authority` 仅在授权 Profile 读取器确认归属后，签署服务器 nonce、Account/environment 及注册表工作区/Session 目标。读取后再次核验 Account 授权和五分钟有效期。独立签名域 `dsh-collaboration-workspace-authority/v1` 绑定完整目标及当前安装/进程，登记签名不能替代。此证明仅说明读取时的归属，不证明 Source 内容、journal 持久性或 prepared 模型配置。服务器必须认证其挑战，并在重新核验当前 Host/Account 的同一事务中消费。

REQ-20261020-0010 增加 `profile.group_input_fence`。挑战将原 Workspace/Session、准备中群的 UUID 与正整数版本绑定到当前账号和环境。只有当前 Profile worker 确认完全匹配的持久输入栅栏后，Host 才签署 `dsh-group-input-fence/v1`。客户端核验完整挑战、当前安装/进程、有效期及签名。Slark 须先认证并消费挑战，再把群从 preparing 切换为 active；此协议方法不执行云端转移。

REQ-20261011-0002 增加 `profile.collaboration_archive_state`。已授权账号的 Host 从当前 Profile worker 读取 Registry 中持久的工作区、会话、token、环境和账号阶段；仅当读取结果等于服务器挑战要求的阶段时签名。独立签名域 `dsh-collaboration-archive-state/v1` 绑定 token 与 `staged`、`prepared`、`archived` 或 `restored` 阶段。私有 worker token 保护读取端点，浏览器视图 cookie 无法调用。此证明只表示一次阶段观察；Slark 仍须认证挑战并协调每次状态转移。

`profile.collaboration_archive_transition` 允许已授权账号的 Main 或 Daemon 连接在当前 Profile worker 中推进同一持久 token，动作依次为 `stage`、`prepared`、`archive`、`restore` 和 `finish_release`。请求在已认证控制参数及精确目标中分别绑定账号与环境，字段不一致时不会调用 worker。Host 在 worker 返回后重新核验账号授权，并拒绝已替换 worker 代际的响应。重复 `stage` 返回实际持久阶段，可能已是 `prepared`、`archived` 或 `restored`。失败或取消的响应可能发生在本地写入已提交之后，调用方须用原 token 对账后重试。

`profile.collaboration_archive_intent` 按精确账号、环境、工作区和 Session 找回原 token 与阶段，调用者无需提供 token。只有当前 Registry 中该归属 Session 没有意图时，才返回 `{archive_phase:"missing",archive_token:null}`。私有 worker 入口、当前 Host 账号授权和 worker 代际共同约束读取；浏览器视图租约不具备此能力。查询结果不确定时，Main 或 Daemon 不得生成替代 token。

`profile.source_snapshot` 在已验证的 Account 绑定下私有读取已有 Source，接受精确工作区/Session/消息/版本，另带 issuer/subject 与字节偏移。每次响应包含原描述符、偏移、总字节数（最多 1 MiB）及规范 base64url 分块；分块恰为剩余字节数与 32 KiB 中的较小值。现有 64 KiB 单帧上限保持不变。客户端限制全程 15 秒，跨块固定当前 peer 与描述符，完成严格 UTF-8 解码后校验含八字段的不透明 Source 封装。消费者校验嵌套内容；云端 seal 与 Native 签名验证完整摘要。读取不准备模型或返回可执行调用。

`profile.model_text` 接受同一 Host 连接上已验证的 Account 绑定，以及一条最多 8 KiB 的非空文本；它不会打开或改变可见 Profile 的视图租约。成功结果包含所选提供方、模型和最多 16 KiB 的回答；拒绝结果只包含分类错误码，其中 `cancelled` 与 `timeout` 分别表示取消与超时。该方法不传输 API Key、工具请求、Session id 或提供方原始错误。

`encodeHostInspectSignaturePayload(request, response)` 返回由安装级 Ed25519 密钥签名的精确 UTF-8 字节。带域隔离的声明绑定 request id、Desktop client id、challenge、选定版本、Host 与安装 id、安装公钥、generation、process nonce、capability 和可执行文件摘要。

响应里的公钥本身不构成信任。Desktop Broker 必须将其与已认证安装记录匹配，并独立比对对端可执行文件的代码签名摘要后才接受签名。迁移流程只能依据其显式同意和校验策略建立该记录；普通连接绝不能静默信任新密钥。

离线 Account 恢复请求 `profile.recovery_inspect`、`profile.recover_offline_account` 和 `profile.open_offline_account` 必须携带 `expected_environment_id`（环境权威 UUID）。客户端在发送这些请求前必须确认 Host 声明 `profile.offline_environment_guard` 能力。Host 可返回 `profile_environment_mismatch` 或 `profile_environment_unproven`，且不打开视图。

<a id="api"></a>

`profile.source_authority` 接受精确服务器挑战，包含 Account/environment、原始 Source 坐标、完整快照摘要与已登记 Host epoch。专用 UTF-8 签名正文由 `dsh-collaboration-source-authority/v1`、NUL 和固定顺序 JSON 元组组成。授权 Profile 必须确认匹配的持久 journal 记录后才能签名；归属或登记签名不能替代。响应不含消息、凭据或可执行调用。云端必须在核验当前 Account/Host 的同一事务中认证并消费 nonce 和快照；签名不授予目标执行权限。

`profile.reference_authority` 另将 `reference_request_digest` 绑定到独立的 Profile 传递授权。签名字节为 `dsh-collaboration-reference-authority/v1`、NUL 和 JSON `[1, sourceSigningPayload, referenceRequestDigest]`；其中 Source 签名正文保留为精确 UTF-8 字符串。Source、工作区或登记签名不能授权引用传递。Profile 授权读取器必须独立返回已提交的 Source 描述符与完整预登记请求摘要；此操作不暴露正文或文件路径。

`profile.reference_capture` 在当前令牌已验证的 Account 下接受最多 32 KiB、绑定 Source 的定位、全部或范围选择，或最多 16 KiB 的非空 Unicode 原文引用、接收对象和用户证据。它规范化私有 Profile 字段顺序，返回最多 32 KiB 的计算描述符、请求和摘要元数据，不含选中字节。父协调器须在捕获前独立确认明确分享意图，并在收到结果后校验完整请求；捕获不授予内容传递或任务受理权限。

`profile.reference_content` 仅接受当前 Account 下的原始 Source、已提交引用请求摘要和字节偏移。每次响应包含一致的 Source 描述符、请求与内容摘要、总长度和最多 32 KiB 的精确规范分块。总内容最多 1 MiB，零字节有效；客户端拼接后核验完整内容。引用字节不扩大 64 KiB 帧预算，也不确认分享或任务受理授权。

`parseHostCollaborationReferenceTarget` 校验私有 worker 查询，其中只有原始 Source 坐标及完整引用请求摘要，不能提供所选字节、快照摘要或授权。`parseHostCollaborationReferenceGrant` 独立校验返回的已提交描述符及请求摘要。

## API

`createHostProjectOperationEvent` 校验 v3 精确源字段并计算事件摘要；`parseHostProjectOperationEvent` 验证完整事件，`encodeHostProjectOperationEventPayload` 返回带独立用途域的规范摘要原像。完整事件不超过 8192 UTF-8 字节，三项摘要分别最多 2000 字节，材料依赖最多 20 条。修订和序号完整保留 int64 十进制字符串；依赖先按 Right ID、再按数值 generation/revision 升序。实时引用只包含定位、版本及原来源摘要，暂存阶段也不携带正文。解析不证明来源归属，也不授予材料导出或留存权。

`profile.collaboration_delivery` 通过顺序上传的规范 base64url 分块传输完整终态答复，每块解码后最多 16 KiB，完整封装最多 1 MiB，答复最多 128 KiB UTF-8。普通 JSON 与 64 KiB 单帧上限保持不变。最终回执不包含答复，使用规范键排序 JSON 签名域 `dsh-collaboration-delivery-receipt-v1`，绑定已验证的 Account、当前安装/进程和原 Profile 提交记录。解析或签名本身均不授予云端确认或执行权威。

| 导出 | 职责 |
|---|---|
| `decodeHostControlFrame(source)` | 严格解析并规范化恰好一帧。 |
| `encodeHostControlFrame(frame)` | 运行时校验并发出恰好一帧规范数据。 |
| `encodeHostInspectSignaturePayload(request, response)` | 生成由黄金向量固定的域隔离签名字节。 |
| `HostControlProtocolError` | 带稳定 code 的脱敏本地失败。 |
| `HOST_CONTROL_MAX_FRAME_BYTES` | 传输共享缓冲上限。 |

<a id="dev-note"></a>

## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

参见[单 Host 控制协议 Agent Note](../../../.agents/notes/implemented/architecture/2026-09-02-single-host-control-protocol.zh.md)。

</details>

<a id="model-experience"></a>

## 运行时不变量

不发布运行时不变量伴随插件：编解码器在输入边界验证完整的消息值结构。

仅供 Main 使用的 `profile.private_twin` 方法使用既有账户连接，每个分片限制为 24 KiB。领取元数据包含 Profile、票据、总字节数和 SHA-256 摘要。Native Host 在向 Worker 回传结果前验证当前 Worker、偏移量和摘要。

Main 客户端在调用 `claim` 时传入 `slarkRead: true`，明确声明支持 Slark 查询。Worker 只在收到这种领取请求后才交付查询。每个结果分片都要通过账户、Profile 和票据检查，Slark 在完成请求前检查目标资源的访问权限。

### 远端工作区目录

远端目录选择器在 Host 的屏幕上运行。选定目录获得绑定配对客户端的 Profile 内确认；`workspace.create` 在60秒内一次消费此确认，拒绝其他路径或客户端。取消不生成确认，选择器确认不会写入日志。Host 仅在安装 worker 命令执行器后公布 `profile.remote_session.directory_picker`。

仅供 Main 使用的 `profile.recovery_materials.describe` 和 `profile.recovery_materials.validate` 沿用既有连接认证字段，完整帧上限为 16 KiB。[严格字段与固定顺序签名载荷](src/recovery-materials.ts) 绑定规范 issuer/subject、安装实例、Profile 和材料承诺。安装签名使用独立的 `DSH-RECOVERY-DESCRIPTOR-v1` 域；恢复包附带的公钥不能作为信任锚。

描述和校验仅证明历史材料属于原 Host，不授予 Account 会话、当前绑定、云权限或 worker 访问。写入材料前，Main 必须比对独立可信的所选身份与操作，核对同一连接上的新挑战以及描述符和材料摘要，并使用本进程的单调时钟限制往返时长。

## 模型体验

无，因为这个本地 Host 控制编解码器不注册任何面向模型的内容。

#### KV Cache 影响

无直接失效；协议不会贡献模型上下文。

<a id="known-limitations-and-deferred-work"></a>

## 已知限制与延后工作

- 远程 Session 创建可携带不透明的工作区和会话 ID，由选定 Profile 验证工作区，并按原生 cwd 和 writer 检查幂等复用会话。会话身份复用要求 `profile.remote_session.session_reuse` 能力。传输命令不接受调用方指定的路径。
- **操作集合有明确上限**——版本 1 解析 `host.inspect`、账号与本地专用 Profile provisioning/restore/open、Profile status/lease-close、迁移导出 begin/read、扩展命令、远程 Session 命令、有界远程 UI 读取、三种原生流（`session/follow`、`workspace/follow` 与 `$events`）与通用错误。远程方法在 Host 执行器发布 capability 前仍不可用；environment、attachment 和 upgrade 操作需要显式扩展协议。
- **传输上限由外部执行**——Unix domain socket carrier 必须在字节上限停止读取，并在首次 codec 失败时关闭连接。
- **密码学策略由外部执行**——密钥持久化、代码签名检查、挑战签名与验证、重放存储和密钥轮换属于 Host identity 与 Desktop broker 包。

MCP 清单可声明 `mcp_remove: true` 和 `mcp_update: true`；缺失表示对应操作不可用。两个字段必须为布尔值，且只允许出现在 MCP 清单中。

技能清单可包含 `skill_invocation: true`，条目可包含成对的布尔字段 `model_invocable`/`user_invocable`。能力缺失时禁用编辑；条目标记缺失表示本地调用配置未知。调用字段只允许出现在技能清单中，不携带指令正文或路径。

技能清单可声明布尔字段 `skill_files`，表示支持经确认的 Markdown 导入；缺失表示不支持。原始 Markdown 放在有大小限制的 JSON 准备载荷内，不传递任意本地路径或上传压缩包。

技能清单可声明布尔字段 `skill_replace`，表示支持经明确确认后替换一个现有 flat/bundle 条目。受大小限制的准备载荷包含条目 ID 和 Markdown；替换与新文件导入分开，始终不接受文件系统路径。

`skill_remove` 是仅允许出现在技能清单中的可选布尔能力。成功删除回执可在可选 reason 字段后包含 `skill_source`：`absent`、`user-dsh`、`user-agents`、`custom`、`bundled`、`runtime` 或 `other`。它描述完成时的默认预设观察结果，不是实时来源清单。缺少该字段的旧回执仍可读取。不返回路径、指令正文或任意来源字符串。

插件清单可声明布尔字段 `plugin_toggle`，条目可包含 `plugin_state`：`enabled`、`disabled`、`mixed` 或 `unsupported`。其他市场不允许这些字段。状态描述组合配置而非实时健康；成功变更回执仍须经 worker 生效确认。能力或条目状态缺失时禁用 Desktop 控件。

插件清单另可声明可选布尔字段 `plugin_update` 和 `plugin_remove`，其他市场不允许这两个字段。Desktop 更新要求受管条目已启用，并通过不可变同名来源预检；卸载接受可独立管理的启用、停用或混合条目。相应能力缺失时控件保持禁用。两种操作复用现有绑定 Profile 的准备/提交/回执合同。

插件清单条目使用不透明包 ID 和有长度限制的 npm 包名，支持带作用域的名称；MCP 和 Skill 清单标签保留原有字符集限制。

技能条目可在调用开关之后成对携带 `skill_source` 与 `skill_status`，仅 `shadowed` 条目随后携带 `effective_source`。来源限定为 `user-dsh`、`user-agents`、`custom`、`bundled`、`runtime` 和 `other`；状态为 `effective`、`shadowed` 或 `not_visible`。这些字段仅适用于技能列表，不包含路径，区别于删除回执在完成时记录的来源。

结果未知的 Skill 删除回执可通过 `skill_restore` 返回有界的 flat/bundle 条目 ID；未知 MCP 回执则可声明 `mcp_restore: true`。插件启停回执可通过 `plugin_restore` 返回有界 npm 包名。全部恢复能力字段互斥，不支持或已恢复时省略。`restored_by` 将历史未知回执关联到成功恢复 UUID，与任一恢复能力字段互斥。恢复回执用 `restores_operation` 指向原操作，两个关联字段均不得指向回执自身。可选字段在 `skill_source` 之后按 `skill_restore`、`mcp_restore`、`plugin_restore`、`restored_by`、`restores_operation` 排序，不传输私有检查点摘要或文件路径。

未知包操作回执可通过 `plugin_complete` 返回闭合的 `action`、`package_name` 和可选 `spec` 字段。动作限定为 install/update/remove；安装和更新要求有界来源，卸载省略来源。该能力与恢复能力及成功解决关联字段互斥。继续执行使用独立的 `completed_by` 和 `completes_operation` UUID，拒绝指向自身及与对应恢复关联字段混用。回执规范顺序在 `plugin_restore` 后加入 `plugin_complete`，随后为 `restored_by`、`restores_operation`、`completed_by` 和 `completes_operation`。意图阶段、原依赖摘要和无关状态摘要保留在 Host 私有记录中。

`parseHostRemoteSessionJson` 向私有 worker 消费者提供现有 Host JSON 限制。它复制已解析数据，拒绝非有限数字、不安全键、过深或过多节点及超限字符串；不授予操作权限。

`profile.collaboration_analysis` 只携带绑定 Account 的准备/派发命令及不可执行的准备描述或原始 JSON 输出。它不接受调用方归属摘要，将编码后的 Source 输入和解码后的输出各限制在32 KiB，验证规范 base64url、UTF-8 和对象 JSON，控制帧限制不变。派发输出另携带安装签名，绑定已验证 Account、当前 Host、原派发 grant 及已保存原始 JSON 摘要。Unix 客户端核验签名和未变输出；服务仍须分别核对当前 Source、attempt 和目标权限。

`profile.collaboration_analysis` 另支持携带有界私有输入的 `profile.source_analysis_recovery` 单独启用 `read_source_output`，只接受普通 Source 的精确坐标。`source_output` 响应包含原描述符，并明确报告输出缺失，或返回历史已消费派发记录、原始输出摘要及有界 base64url JSON。已保存响应携带安装签名回执；客户端必须按当前 Account 和 Host 身份验证。坐标、派发、字节或回执字段变化均拒绝。历史租约过期只允许读取证据；云端尝试和受理校验仍独立执行。

`profile.source_live_resume` 独立启用 `resume_source`，输入为原始有界 Source 内容。响应必须包含相同 Source 坐标的 prepared 元数据。调用方仍须取得当前云端派发许可；命令不携带模型或调用方提供的绑定身份。

`capture_reply` 和 `prepare_clarification`。补充捕获返回 `reply_source`，仅包含 captured/recovered Source 描述符；完整输入准备返回 `prepared`。命令与结果字段及操作对应的结果类别均严格核验，帧和 JSON 预算不变。补充捕获不授予模型派发资格。


`profile.root_authority` 使用独立的 `dsh-collaboration-root-authority/v1` 签名域。挑战包含完整 Source 挑战，以及 namespace、根任务/trace ID、原始命令 ID 与业务 payload 摘要。Host 在签名前从 Account 已授权的 Profile journal 读取匹配元数据，并在读取后再次检查授权和有效期。仅有 Source 签名不能授权根。新签发证明可以改变传输 nonce、请求 ID 与 Host epoch，原业务绑定保持不变。固定 UTF-8 元组由与 Slark 共用的 `tests/fixtures/root-authority-v1.json` 锁定。云端消费者仍须在根受理事务中独立持久化并消费挑战、重算业务摘要及重新核验当前 grant。

`profile.root_journal` 仅接受已有 namespace/command 和原始 Source 坐标上的 `read` 或 `accept`。回复只包含有界元数据，Source 正文通过 `profile.source_snapshot` 传输。accept 回复必须包含原根的完整原始受理回执。解析器校验字段与身份，Host 检查当前 Account 授权；已记录回执不授予执行权限。

`profile.root_analysis` 能力允许在既有分析方法上使用 `prepare_root`。输入只包含 namespace、续接策略和原 Source 输入；`root_prepared` 回复将 prepared 或 recovered 元数据绑定到已持久化根描述。仅含 Source 的回复或不同 Source 描述都会被拒绝。派发仍绑定原存活尝试，恢复出的根元数据不能创建新调用。

`profile.root_capture` 独立启用 `capture_root`、`start_captured_root` 和 `release_captured_root`，输入均为不变的原始 Root。捕获返回 `root_captured`，包含 captured/recovered Source 与 Root 描述符，拒绝 attempt 字段。可选的 `context_receipt` 通过 `dsh-root-text-context/v1` 签名绑定完整严格六字段文本入口摘要、原 Root 和当前 Account/Native 进程；恢复或扩展输入不获得回执。客户端验证签名和准确的入口摘要；服务端仍须核对密封 Source、注册 peer 和当前权限，回执不声明普通 Session 历史的状态。启动保留调用返回既有的 `root_prepared` 元数据，释放返回 `root_capture_released`。这些操作不授予云端路线或执行权限。

`profile.root_analysis_recovery` 单独启用 `read_root_output`。响应绑定原根、已消费的派发元数据与保存的 JSON 摘要，或明确报告输出缺失。已保存响应携带安装签名回执；客户端必须按当前 Account 和 Host 身份验证。历史租约到期不会删除证据，也不会授予派发权限。输出解码后仍限制为 32 KiB，完整控制帧维持 64 KiB 上限；不返回提示词或可执行 handle。

独立能力 `profile.root_lookup` 允许 `recover_root` 携带原 namespace、策略和 Source 输入。响应必须为包含不可执行 `recovered` 元数据的 `root_prepared`；不能回退到 `prepare_root` 或返回存活尝试。

`profile.root_pending_lookup` 独立允许 `reconcile_root` 查询 admitted 或 pending 根。其输入与不可执行的 recovered 响应均与 `recover_root` 相同，不授予受理、准备或派发权限。

`profile.root_live_resume` 独立允许 `resume_root`，根输入必须匹配原始准备。响应必须包含同一根的 prepared 元数据；调用模型前仍须取得当前云端派发许可。

`profile.root_planning_attempt_authority` 将新规划请求、前驱、预期计划版本、完整输入摘要和实际模型身份绑定到原 root/trace 与当前 Source 挑战。独立签名域不能复用根受理或 Source 签名。精确解析器复制并冻结元数据；固定 UTF-8 元组和 Ed25519 夹具与 Slark 共用。`matchHostRootPlanningAttemptDescriptor` 比对私有持久元数据与挑战；解析和签名不确认云端 nonce 消费、前驱可替代性或派发权限。

`profile.root_planning_attempt` 单独声明通过 `profile.collaboration_analysis` 提供新准备和派发。`prepare_root_attempt` 只接受原根查询，返回包含有界持久元数据的 `root_attempt_prepared`；调用方不能覆盖模型、前驱或归属。`dispatch_root_attempt` 携带新请求 ID 和父协调方已认证的 grant。私有检查使用 worker analysis token，不是 Main 命令。描述符解析器匹配根坐标及可选尝试身份，不建立生命周期或云端权限。

`read_root_attempt` 要求 `profile.root_planning_attempt_recovery`，仅返回原根元数据、最新尝试、已消费授权及可选的已保存输出。解析器绑定原 Source、trace、模型和 manifest，核验输出摘要，并保留已过期的派发事实。这些证据不授予新派发或租期延长。

`profile.root_execution_journal` 启用私有 analysis 传输上的 `root_execution_journal` 命令。请求操作及响应记录是最大 8 KiB 的独立 JSON，调用方不能提供 Account 绑定摘要。Profile 校验操作字段及持久化 root/task 身份，Main 校验记录摘要和已认证的云端回执。null 读取结果仅表示本地没有命令，不证明云端未受理，也不授予执行权限。

独立的 `profile.root_feedback` 能力允许在同一私有分析传输中传递有界的 `root_feedback` 操作与观察记录。Account 绑定仍由父进程负责。观察记录区分持久入队、已接纳的 Session 上下文及已观察到的助手续跑；其中不含结果文本或签名，不能独立认证云端消费。

消费回执采用独立的 `dsh-collaboration-consumption-receipt-v1` 签名域。提交将原根 trace、执行命令、消费尝试和逻辑步骤绑定到实际 Session 事件坐标、首次持久化前缀及本地 journal 提交。投递签名不能替代消费证据。这些编解码器仅确立语法，不授予权限。

首条回复凭据使用 `dsh-collaboration-continuation-observation-v1` 签名域。commit 嵌套原消费 commit，并独立绑定观察 ID、`assistant_message_committed`、助手事件序号和观察到的持久前缀。消费签名不能证明此域；凭据不包含回复正文或完成声明。

`profile.remote_ui_stream.session_list` 声明支持 `args` 为空的 `session/list` 游标。每次打开、轮询和关闭仍由所属视图租约授权；结果通过现有的 16 KiB 分块传输，不提高 64 KiB 控制帧上限。

闭合的会话命令集还包含 `session.select_model`（提供方、模型和可选思考强度）与 `session.select_agent`（预设）。两者均携带精确会话 ID 和必需的控制权证明；执行前校验文本上限并拒绝未知字段。

绑定 view lease 的 `workbench/read` 流只允许 `workspaceFiles/read`、`readBytes`、`stat` 和 `list`，并校验精确的工作区范围与路径参数。它使用 Profile 进程内的 Connection Fetch handler，保留原有 JSON 或 multipart RPC 响应。按序分块不超过 16 KiB，完整响应上限为 34 MiB。取消会关闭所属 reader；未知接口与授权选择字段在派发前被拒绝。

同一文件能力也允许精确的 `workspaceFiles/changes` 流。Gateway 范围查找与文件系统策略继续负责授权；页面取消释放所属 watcher，每次 Host 轮询仍要求原 view lease。

个人 `settings.apply` 命令只允许原有 update、replace、mutate 表单操作。它保留 provider 的版本校验与脱敏 namespace 响应，意图上限 32 KiB，拒绝授权选择字段和不安全 JSON，并保留类型化冲突/拒绝结果，不返回私有异常文本。它不会改变选中 Profile，也不会获取会话控制权。

个人 `credentials.apply` 命令只允许精确的 set/unset。引用名沿用原语法且最多 128 字符，只写值最多 16 KiB。存储由原凭据 provider 负责。成功不返回值，已知拒绝的详情只包含引用名，不回显 provider 值或私有诊断。

受控终端操作保留原Gateway参数并拒绝跨会话输入；shell输入与生命周期变更必须使用当前Host签发的会话控制权证明。

内部操作来源编解码器分别使用安装观察和云端归属签名域。它们绑定实际Account/Profile/Bot、原Root/消费记录和精确的原生事件摘要；观察JSON上限32KiB，包含在原64KiB帧内。稳定的原始来源引用不包含新nonce、签名、时间或增长的历史。解析只验证语法；原记录关联、固定密钥验证和认证请求范围内的provider仍由调用者负责。独立 `profile.project_operation_origin` 能力控制私有分析传输中的闭合 `root_operation_origin` read/bind 操作。Unix 提供实际 Account/Profile/peer 字段，调用者不能覆盖。读取页在32KiB内包含至多50对完整事件，并返回最后一对的结果序号。空页使用 null 观察和游标及 eof=true。绑定仅在消费者确认后返回 published=true。来源范围版本允许规范的零，绑定代次仍须为正数；不暴露记忆能力。

项目操作记忆编解码器实现冻结 v3 的 owner-private 受限子集：`prepare_snapshot`（含 resume）、`history_page`、`delta_page`、`search`、`evidence`、`apply`（stage/finalize）和 `receipt`。精确解析器拒绝未知字段、非规范坐标、不一致的请求/结果/证明摘要、无效页面进度及超限的完整结果。签名字节使用声明顺序的嵌套数组；`tests/fixtures/project-operation-memory-v3-owner-private.json` 独立于编码器锁定字面 UTF-8 字节和摘要。finalize 与 receipt 结果保留 Doc21558 的准确字段。已认证的私有服务使用这些编解码器；记忆 capability 广告保持禁用。[Desktop Host](../desktop-host/README.zh.md) 负责当前授权、安装签名及持久 source-export 元数据。支持范围仍限于 `owner_private`、`audienceVersion: '1'`、`presentationVersion: 'v1'` 和非 null 的历史边界；群/版本化受众及更广的冻结 v3 scope 尚不支持。解析和摘要只校验语法与一致性；固定密钥签名验证、当前接收者/来源/导出权限、持久进度和激活仍由 provider 负责。这些编解码器不改变 `private_history` 或模型上下文。

插件清单接受可选的 `plugin_versions: 1`，仅在请求时返回同名标记。协商后的插件行可在 `plugin_state` 后包含 `plugin_version`；它是长度受限的实际安装包版本，不能使用目标版本或历史账本代替。缺失表示未知。旧请求保留原有响应字段；此元数据不代表新 worker 已加载确认。

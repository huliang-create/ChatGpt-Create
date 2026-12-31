# 开源参考首次审查（2027-01-01）
证据等级：网页源码/配置片段、维护者文档、设计推测、实机验证分别记录；本轮未取得完整固定提交镜像，未构建运行上游，不算深度审查完成。不复制任何源码或品牌。
| 项目 | 直接证据和许可 | 迁移与边界 |
|---|---|---|
| Veyon | [ScreenLockFeaturePlugin.cpp](https://github.com/veyon/veyon/blob/main/plugins/screenlock/ScreenLockFeaturePlugin.cpp) 的代码片段：Start/Stop 转发到 worker，锁定 widget 在用户会话创建，服务初始化恢复输入；文件声明 GPL-2.0-or-later。 | 可优先用官方独立屏控，验证教师广播、黑屏和解除。不可从该片段推断锁定后可监听输入；锁定失败或断连需明确状态。 |
| LearnSite | [仓库](https://gitee.com/nylon26/openlearnsite) master 树含 App_Code、api、数据库、Seat、Tests，页面列出 v2.0.0.8.20261030184909 标签、GPL v3 文本及 IIS/.NET4.8/SQL Server 部署说明；[web.config.docker](https://gitee.com/nylon26/openlearnsite/blob/master/web.config.docker) 页面可达但内容未充分核验。 | 候选独立教学平台，仅确认目录和文档，尚不能确认认证/提交/导出行为、Docker 真实配置或固定版本授权。必须下载标签、锁提交、逐条走通两人提交和隔离才决定复用。 |
| ClassIsland | [仓库 README](https://github.com/ClassIsland/ClassIsland) 声明 Core、PluginSdk、Shared.Ipc、Shared 为 LGPLv3，其余 GPLv3；[插件入口文档](https://docs.classisland.tech/dev/plugins/plugin-base.html) 展示插件初始化与服务注册；源码子目录访问失败。 | 借鉴可插拔模块与配置，不直接引入 DLL、不复制界面，课堂岛独立实现。插件源码、安全与生命周期尚待核实。 |
| PowerToys | [MouseHighlighter.cpp](https://github.com/microsoft/PowerToys/blob/main/src/modules/MouseUtils/MouseHighlighter/MouseHighlighter.cpp) 公开源码片段按点击类型建绘制点，按住、移动、释放及淡出分别处理；[MIT 许可](https://github.com/microsoft/PowerToys/blob/main/LICENSE)。 | 借鉴短时可视化与演示结束释放，双击合并及接收端坐标是 SmartLab 新设计；不把本机特效可见等同于广播可见。 |

流程转化：教师发布/锁屏→学生收到清晰状态→本机执行或等待→服务端记录回执/证据→教师看未解决异常。正常提交应显示正确版本；格式不符给另存提示，保存失败不改原文件；断网保留工作，换班拒绝旧会话重试。设备锁定异常显示不可测，不能误报没有活动。
下一轮：在可访问上游的授权环境中记录准确 commit/tag、完整许可证/依赖清单、认证相关文件、提交/文件服务、配置、操作接口及 Windows 构建；建立小型虚拟班试跑。不得以 README 代替源码/实机验证。许可证最终适用范围与分发义务需正式审查。

## LearnSite 二次证据
更值得深入的是 master 的 [LabLoginApi.ashx](https://gitee.com/nylon26/openlearnsite/blob/master/api/LabLoginApi.ashx) 与 [LabControlApi.ashx](https://gitee.com/nylon26/openlearnsite/blob/master/api/LabControlApi.ashx)：已读 C# 请求分发片段，前者分发班级信息、名单、学生登录与教师控制状态查询；后者分发关闭许可及状态查询。说明存在面向机房的入口，值得优先做适配性试验，不等于稳定或可安全对外开放。实际认证、角色作用域、过期、数据格式、校验与回执尚须固定版本逐函数审查。暂不调用这些接口，不将其暴露给外部 AI。

# SmartLab

面向小学信息科技自主学习的机房平台。学生在 Windows 原生工具里制作作品，系统负责自助纠错、课堂管理及可靠回执。

**当前版本 0.1.0-dev：仅合成数据参考工程。不可用于真实课堂、局域网服务、真实学生或 NAS。** 未实现 Windows 客户端、屏幕控制、真实认证、持久化生产文件服务、手机助手或真正的键鼠监听。

## 本地运行
Python 3.12，无第三方包。从本目录执行：

    python -m unittest discover -s tests -v
    python -m smartlab.server --port 8765

访问 http://127.0.0.1:8765/health 。程序在终端打印随机生成的演示角色令牌，仅供本机合成数据测试；默认内存数据，退出即清空。可选 --db local/demo.db（先创建 local 目录）；不提交数据库。按 docs/architecture/api.md 调用。测试包含 48 个并发模拟 HTTP 客户端，但不是实机压力测试。

## 工程入口
- [需求基线](docs/requirements/baseline.md)
- [总体架构](docs/architecture/design.md)
- [API](docs/architecture/api.md) / [数据库](docs/architecture/database.md)
- [技术决策](docs/decisions/0001-foundation.md)
- [开源拆解](docs/references/teardown.md)
- [验收计划](docs/development/test-plan.md)
- [测试记录](docs/development/2027-01-01.md)
- [开发规范](AGENTS.md) / [路线](ROADMAP.md) / [日志](CHANGELOG.md)

仅在 SmartLab 目录内工作。仓库公开；不得提交校徽原件、真实配置、学生名单、文件及凭证。

补充参考模块：smartlab/workflow.py 提交提示纯状态函数；smartlab/extensions.py 独立模拟平台票据/成果事件模型。两者均未连接 Windows 或真实外部平台。

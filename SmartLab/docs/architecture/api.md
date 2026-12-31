# HTTP API
## 0.1.0-dev 实际可运行
本机 HTTP，JSON，Authorization: Bearer <进程生成的演示令牌>。禁止生产调用；没有 TLS、正式密码、注册、限流或生产鉴权。
| 方法和路径 | 角色 | JSON 请求 |
|---|---|---|
| GET /health | 无 | 无 |
| POST /v1/demo/lessons | teacher | {} |
| POST /v1/demo/signin | 指定设备 | lesson, device, student |
| POST /v1/demo/submissions | session | task, request_id, filename, kind (draft/formal), content (base64 UTF-8 text) |
| POST /v1/demo/progress | teacher | lesson |
| POST /v1/demo/cleanup-preview | teacher | receipt, digest |

开课返回 lesson 与 task；签到返回 session；提交返回 id/lesson/task/kind/digest/revision/size。重试使用同 request_id，修改内容则 409。403 非法角色/会话，404 任务或路由不存在，409 冲突，413 HTTP 大小，422 文件/参数不符。仅支持 .txt 的小型演示，不适用实际 WPS 文件。预览永远禁止删除。

## 未来契约（拟议，不可调用）
生产 /v1；TLS、OIDC 或等价认证、角色+班级+课次+任务作用域；请求 ID、错误码、审计关联，所有写操作幂等。
- POST /lessons、/lessons/{id}/switch、/sessions/checkin；GET /tasks、POST /tasks（对象范围必填）。
- POST /uploads/init、PUT /uploads/{id}/parts/{n}、POST /submissions，返回 pending 或已验证 receipt；GET /receipts/{id} 仅授权人员；停课后不接受新工作，续传限定原授权。
- POST /device-commands/proposals {action, targetIds, lessonId, params, requestId}；POST /device-commands/{id}/confirm 需教师本人确认，不能由语音文本代替；GET /device-commands/{id}/results 返回逐机状态。允许动作由枚举及白名单限定。
- POST /students/{id}/password-reset/proposals 独立确认，目标绑定稳定学生 ID；一次性激活凭据，不回显旧密码。
- POST /extensions/tickets 绑定 provider、task、attempt；一次性兑换并返回匿名关联 ID；POST /extensions/events {eventId,provider,taskId,attemptId,artifactType,artifactRef,revision,status,occurredAt} 校验来源、归属、重放及版本顺序。
- POST /activity/windows 仅授权设备与当前课次，mode、windowId、按键/点击/移动窗口计数、availability；拒绝额外输入内容字段；去重，课堂统计汇总。
- POST /scenes/{id}/proposals 逐项评估风险；GET /capabilities 只读实际支持能力。

### 扩展参考模型
smartlab/extensions.py 实现独立内存模拟：issue、redeem、event、revoke_lesson。票据绑定合成身份、任务与 provider，60 秒单次兑换，attempt 有效 300 秒；事件去重、拒绝旧 revision，换课显式撤销。没有 HTTP endpoint，未与真实课堂数据库连接，生产需要正式服务认证、持久化和事务。

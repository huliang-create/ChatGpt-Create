# 数据库与一致性
当前可执行 schema 为 smartlab/schema.sql：students、lessons、tasks、sessions、artifacts；唯一索引约束单课、学生/机位单会话和幂等键、版本；SQLite 事务保存内容与回执，演示将正文放 BLOB，生产不如此设计。演示重启撤销有效会话；固定座位，无真实密码。生产选择待 LearnSite 对接及负载审查决定。
拟议：
- schools、users、roles、role_scopes、students、class_memberships（有效期）、devices、seats、timetables、lessons、sessions、personal_unlocks。
- course_templates、tasks、task_targets、resources、delivery_receipts。
- blobs(hash,size,storage_key,state)、artifacts(owner,task,kind)、artifact_versions、submission_receipts（唯一 owner+task+request_id）、quotas、backup_manifests、cleanup_plans。
- commands、command_targets、command_approvals、event_outbox、audit_events、activity_aggregates（仅汇总且设 TTL）。
- providers、launch_tickets、result_events（provider+event_id 唯一）、evaluations、points_ledger、branding。
生产约束：跨学校/班级隔离必须服务端检查；提交完整版本后才产生正式回执；对象先写 staging，哈希校验后落盘，事务关联，孤立对象后台核查不自动删除学生原件。配额原子保留。唯一有效会话在并发事务保证。密码使用成熟慢哈希方案，令牌只保存摘要，审计不记录敏感内容。数据库与对象一致恢复点；独立副本恢复演练与版本迁移回退。

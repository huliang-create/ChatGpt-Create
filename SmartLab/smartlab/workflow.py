"""Pure UI state contract; caller must supply validated observations, not guesses."""

def submission_hint(*, online=True, stable=True, readable=True, has_required=True,
                    actual_format=True, valid_name=True, receipt_verified=False):
    if not online:
        return ("pending", "网络暂时断开，原文件还在。恢复后再试一次。")
    if not stable or not readable:
        return ("waiting_save", "请先按 Ctrl+S 保存，我会再检查。")
    if not has_required:
        return ("missing", "还缺必交文件，请按任务要求补齐。")
    if not actual_format:
        return ("wrong_format", "请回到原软件，另存为任务要求的文件类型。")
    if not valid_name:
        return ("wrong_name", "请按任务示例检查文件名称。")
    if receipt_verified:
        return ("submitted", "已经交好，老师已收到这个版本。")
    return ("ready", "可以提交，等待服务器确认。")

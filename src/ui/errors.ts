import type { ErrorCode, ErrorPayload } from '../bridge';
import type { Text } from './i18n';

export interface FormattedError {
  code: ErrorCode;
  title: string;
  detail: string;
  raw: string;
  retryable: boolean;
}

type ErrorFormatter = (
  t: Text,
  details: Record<string, unknown>,
  raw: string,
) => { title: string; detail: string; defaultRetryable: boolean };

function str(details: Record<string, unknown>, key: string): string {
  const val = details[key];
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

function listStr(details: Record<string, unknown>, key: string): string {
  const val = details[key];
  if (Array.isArray(val)) return val.map(v => String(v)).join(', ');
  return str(details, key);
}

const ERROR_FORMATTERS: Record<ErrorCode, ErrorFormatter> = {
  PROTOCOL_INCOMPATIBLE: (t, d) => {
    const ver = str(d, 'service_version');
    return {
      title: t('后台协议版本不兼容', 'Background service protocol mismatch'),
      detail: ver
        ? t(
            `当前运行的旧版后台（v${ver}）与本客户端不兼容，请先停止旧后台再启动新版。`,
            `The running service (v${ver}) is incompatible with this client. Stop the old service first.`,
          )
        : t(
            '检测到旧版 SerialDuo 后台，请先停止旧后台再启动新版。',
            'Stop the legacy SerialDuo service before starting the new one.',
          ),
      defaultRetryable: false,
    };
  },

  AUTH_FAILED: t => ({
    title: t('后台会话鉴权失败', 'Service authentication failed'),
    detail: t(
      '与共享后台的握手密钥校验未通过，请尝试重启后台服务。',
      'Handshake secret verification with the background service failed. Try restarting the service.',
    ),
    defaultRetryable: false,
  }),

  GUI_ALREADY_CONNECTED: (t, d) => {
    const mode = str(d, 'mode');
    return {
      title: t('已有桌面窗口正在连接后台', 'Another desktop window is already connected'),
      detail: mode
        ? t(
            `通道 ${mode} 已被另一个 SerialDuo 桌面实例占用，请切回已打开窗口。`,
            `Channel "${mode}" is already claimed by another SerialDuo Desktop instance.`,
          )
        : t(
            '同一时间仅允许一个 SerialDuo 桌面实例连接共享后台。',
            'Only one SerialDuo Desktop window can attach to the shared service at a time.',
          ),
      defaultRetryable: false,
    };
  },

  TOO_MANY_CLIENTS: (t, d) => {
    const limit = str(d, 'limit');
    return {
      title: t('接入客户端数量已达上限', 'Client connection limit reached'),
      detail: limit
        ? t(
            `已达到最大客户端上限（${limit}），请断开闲置的 MCP 或 Telnet 会话后重试。`,
            `Reached maximum client limit (${limit}). Disconnect idle MCP or Telnet sessions and retry.`,
          )
        : t(
            '接入的外部客户端数量已满，请断开闲置会话后重试。',
            'Maximum number of external clients reached. Disconnect unused sessions and retry.',
          ),
      defaultRetryable: true,
    };
  },

  INVALID_PARAMS: (t, d) => {
    const field = str(d, 'field');
    const reason = str(d, 'reason');
    return {
      title: t('参数无效', 'Invalid parameters'),
      detail: field
        ? t(
            `字段「${field}」不符合要求${reason ? `（${reason}）` : ''}，请检查输入配置。`,
            `Field "${field}" is invalid${reason ? ` (${reason})` : ''}. Check your settings.`,
          )
        : t(
            '请求参数缺失、超出范围或与当前流控配置冲突。',
            'One or more parameters are missing, out of range, or conflict with flow control.',
          ),
      defaultRetryable: false,
    };
  },

  PORT_NOT_OPEN: (t, d) => {
    const port = str(d, 'port');
    return {
      title: t('串口尚未打开', 'Port is not open'),
      detail: port
        ? t(`请先连接 ${port} 再执行此操作。`, `Connect ${port} before performing this action.`)
        : t('目标串口当前未处于打开状态。', 'The target serial port is currently closed.'),
      defaultRetryable: false,
    };
  },

  PORT_ALREADY_OPEN_CONFLICT: (t, d) => {
    const port = str(d, 'port');
    return {
      title: t('串口已按不同参数打开', 'Port already open with different settings'),
      detail: port
        ? t(
            `${port} 已被其他会话以不同串口参数打开，可使用在线重配或先关闭后重连。`,
            `${port} is already open with conflicting serial parameters. Reconfigure it online or close it first.`,
          )
        : t(
            '该串口已以其他参数打开，请使用在线重配或关闭后重连。',
            'Port is already open with conflicting parameters. Reconfigure or close it first.',
          ),
      defaultRetryable: false,
    };
  },

  PORT_DISCONNECTED: (t, d) => {
    const port = str(d, 'port');
    return {
      title: t('物理串口已断开', 'Serial port disconnected'),
      detail: port
        ? t(
            `${port} 物理连接已中断（如拔线或板卡重启），日志与会话仍保留，可排查后手动重连或关闭。`,
            `${port} physically disconnected. Logs and session state remain preserved for inspection.`,
          )
        : t(
            '设备已拔出或底层 I/O 中断，当前会话保持只读以供排查。',
            'Device was unplugged or I/O failed. The session stays open for diagnostics.',
          ),
      defaultRetryable: false,
    };
  },

  PORT_SUSPENDED: (t, d) => {
    const port = str(d, 'port');
    const reason = str(d, 'reason');
    return {
      title: t('串口处于烧录暂放状态', 'Port is suspended'),
      detail: t(
        `${port || '当前串口'} 已暂放物理句柄${reason ? `（原因：${reason}）` : ''}，恢复连接后才可继续写入。`,
        `${port || 'Port'} handle is currently suspended${reason ? ` (${reason})` : ''}. Resume the port to write again.`,
      ),
      defaultRetryable: true,
    };
  },

  PORT_BUSY: (t, d) => {
    const blockers = listStr(d, 'blockers');
    return {
      title: t('串口正忙，操作受阻', 'Port is busy'),
      detail: blockers
        ? t(
            `当前存在活跃占用（${blockers}），请等待完成或确认后强制执行。`,
            `Blocked by active activity (${blockers}). Wait for completion or confirm a forced action.`,
          )
        : t(
            '当前存在在途写入、命令执行或外部客户端占用，请稍后重试。',
            'Blocked by pending writes, active executions, or connected clients. Retry shortly.',
          ),
      defaultRetryable: true,
    };
  },

  HWID_MISMATCH: (t, d) => {
    const expected = str(d, 'expected_hwid');
    const actual = str(d, 'actual_hwid');
    return {
      title: t('硬件标识不匹配', 'Hardware ID mismatch'),
      detail:
        expected || actual
          ? t(
              `检测到端口硬件标识已变化（预期 ${expected || '未知'}，实际 ${actual || '缺失'}），已阻止误连。`,
              `Hardware ID changed (expected ${expected || 'unknown'}, got ${actual || 'none'}). Operation aborted to prevent connecting to the wrong board.`,
            )
          : t(
              '该串口号对应的物理硬件已变化或移除，已中止自动恢复。',
              'The physical device on this port changed or was removed. Recovery aborted.',
            ),
      defaultRetryable: false,
    };
  },

  EPOCH_MISMATCH: (t, d) => {
    const port = str(d, 'port');
    return {
      title: t('串口会话已更新', 'Port session has changed'),
      detail: port
        ? t(
            `${port} 已被重新打开，旧会话操作已取消，请刷新后重试。`,
            `${port} was reopened in a new epoch. Refresh and retry your action.`,
          )
        : t(
            '串口连接代次（epoch）已变更，旧操作已失效。',
            'The port epoch changed because the port was reopened. The stale operation was rejected.',
          ),
      defaultRetryable: false,
    };
  },

  WRITE_LOCKED: (t, d) => {
    const holder = str(d, 'holder_name') || str(d, 'holder');
    return {
      title: t('串口写锁被占用', 'Port write lock is held'),
      detail: holder
        ? t(
            `写入权限当前由「${holder}」独占，可在权限菜单中解除或一键抢占。`,
            `Write access is locked by "${holder}". Release or force-takeover the lock in Permissions.`,
          )
        : t(
            '写入权限正被其他会话独占，请先解锁或执行抢占。',
            'Another session currently holds the exclusive write lock.',
          ),
      defaultRetryable: true,
    };
  },

  PERMISSION_DENIED: (t, d) => {
    const policy = str(d, 'policy');
    return {
      title: t('当前权限策略拒绝写入', 'Write rejected by permission policy'),
      detail: policy
        ? t(
            `端口当前处于「${policy}」策略，外部会话无权执行此写入或控制操作。`,
            `Port policy "${policy}" forbids this write or hardware control operation.`,
          )
        : t(
            '端口当前处于只读模式或调用者角色权限不足。',
            'Port is in read-only mode or the caller lacks write permission.',
          ),
      defaultRetryable: false,
    };
  },

  APPROVAL_DENIED: (t, d) => {
    const reason = str(d, 'reason');
    return {
      title: t('写入审批被拒绝', 'Write approval denied'),
      detail:
        reason === 'no_gui'
          ? t(
              '当前无桌面端在线，安全策略以 Fail-Closed 自动拒绝了待审写入（0 字节写入）。',
              'No desktop UI is connected; write was automatically denied fail-closed (0 bytes written).',
            )
          : t(
              '用户已拒绝此次高危或待审写入请求，未向串口发送任何字节。',
              'The write approval request was rejected. Zero bytes were written to the port.',
            ),
      defaultRetryable: false,
    };
  },

  APPROVAL_TIMEOUT: (t, d) => {
    const secs = str(d, 'timeout_seconds');
    return {
      title: t('写入审批已超时', 'Write approval timed out'),
      detail: secs
        ? t(
            `超过 ${secs} 秒未确认，请求已自动取消（0 字节写入）。`,
            `No decision within ${secs}s. The request timed out with zero bytes written.`,
          )
        : t(
            '审批等待超时，请求已取消，未写入任何数据。',
            'Approval request timed out before confirmation. Zero bytes were written.',
          ),
      defaultRetryable: true,
    };
  },

  WRITE_QUEUE_FULL: (t, d) => {
    const limit = str(d, 'limit');
    return {
      title: t('串口发送队列已满', 'Port write queue is full'),
      detail: limit
        ? t(
            `待发写请求已达队列上限（${limit}），请放缓发送速率后重试。`,
            `Pending writes reached queue limit (${limit}). Slow down and retry.`,
          )
        : t(
            '串口待发队列已满，请等待当前数据发送完成。',
            'The write queue is saturated. Wait for pending writes to drain.',
          ),
      defaultRetryable: true,
    };
  },

  PARTIAL_WRITE: (t, d) => {
    const written = str(d, 'bytes_written');
    const total = str(d, 'total_bytes');
    return {
      title: t('串口发生半写中断', 'Partial serial write occurred'),
      detail:
        written && total
          ? t(
              `仅成功写入 ${written} / ${total} 字节，为防重复执行副作用，请勿盲目重试，先核查设备状态。`,
              `Only ${written} of ${total} bytes were written. Do not blindly retry; inspect device state first.`,
            )
          : t(
              '数据仅部分写入串口，严禁盲目自动重试，请先确认目标板状态。',
              'Payload was only partially written. Inspect device state before retrying.',
            ),
      defaultRetryable: false,
    };
  },

  DEVICE_IO_ERROR: (t, d) => {
    const port = str(d, 'port');
    const osErr = str(d, 'os_error');
    return {
      title: t('串口底层设备 I/O 错误', 'Serial device I/O error'),
      detail: t(
        `${port ? `${port} ` : ''}打开、配置或读写设备失败${osErr ? `（OS 错误：${osErr}）` : ''}，请检查驱动、占用或线缆。`,
        `${port ? `${port}: ` : ''}Failed to open, configure, or access device${osErr ? ` (OS error: ${osErr})` : ''}. Check drivers, port contention, or cabling.`,
      ),
      defaultRetryable: false,
    };
  },

  INVALID_CURSOR: t => ({
    title: t('历史或流游标无效', 'Invalid stream or history cursor'),
    detail: t(
      '游标格式非法或已属旧会话，请重置游标并重新检索。',
      'Cursor token is malformed or belongs to a previous epoch. Reset and retry.',
    ),
    defaultRetryable: false,
  }),

  HISTORY_CHANGED: t => ({
    title: t('历史日志段已滚动淘汰', 'History log segments rotated'),
    detail: t(
      '较旧的日志分段已被容量环清理，请刷新历史时间线继续浏览。',
      'Older journal segments were evicted by the ring capacity limit. Refresh history to continue.',
    ),
    defaultRetryable: true,
  }),

  CAPTURE_NOT_FOUND: (t, d) => {
    const id = str(d, 'capture_id');
    return {
      title: t('未找到指定的采集文件', 'Capture file not found'),
      detail: id
        ? t(
            `采集记录「${id}」不存在或已被配额淘汰。`,
            `Capture "${id}" does not exist or has already been evicted.`,
          )
        : t(
            '目标采集记录不存在或已被清理。',
            'The requested capture record was not found or has been pruned.',
          ),
      defaultRetryable: false,
    };
  },

  CAPTURE_QUOTA_EXCEEDED: (t, d) => {
    const limit = str(d, 'limit_bytes');
    return {
      title: t('采集存储空间超出配额', 'Capture storage quota exceeded'),
      detail: limit
        ? t(
            `采集文件超出配额限制（${limit} 字节），请清理旧采集或调整日志配额。`,
            `Capture exceeded storage quota (${limit} bytes). Prune old captures or raise the quota.`,
          )
        : t(
            '采集文件超出单文件或总配额上限，请开启 LRU 淘汰或清理旧文件。',
            'Capture exceeded single-file or total quota limit. Enable LRU eviction or prune captures.',
          ),
      defaultRetryable: false,
    };
  },

  OPERATION_CANCELLED: t => ({
    title: t('操作已取消', 'Operation cancelled'),
    detail: t(
      '当前等待或执行已被用户或客户端主动中止。',
      'The in-flight operation was cancelled by user or client request.',
    ),
    defaultRetryable: false,
  }),

  SERVICE_STOPPING: t => ({
    title: t('后台服务正在停止', 'Background service is stopping'),
    detail: t(
      'SerialDuo 共享后台正在优雅收尾关闭，暂不接受新请求。',
      'SerialDuo background service is shutting down gracefully and cannot accept new requests.',
    ),
    defaultRetryable: false,
  }),

  SERVICE_OFFLINE: t => ({
    title: t('后台服务未运行', 'Background service is offline'),
    detail: t(
      '无法连接到 SerialDuo 共享守护进程，可点击左下角状态指示启动或重启后台。',
      'Cannot reach the SerialDuo background daemon. Click the service status indicator to start or restart it.',
    ),
    defaultRetryable: true,
  }),
};

export const ERROR_CODES = Object.keys(ERROR_FORMATTERS) as ErrorCode[];

export function isKnownErrorCode(code: unknown): code is ErrorCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_FORMATTERS, code);
}

function extractPayload(err: unknown): ErrorPayload {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (rec.error && typeof rec.error === 'object') {
      return extractPayload(rec.error);
    }
    if (isKnownErrorCode(rec.code)) {
      return {
        code: rec.code,
        message: typeof rec.message === 'string' ? rec.message : rec.code,
        retryable: typeof rec.retryable === 'boolean' ? rec.retryable : false,
        details:
          rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)
            ? (rec.details as Record<string, unknown>)
            : undefined,
      };
    }
  }

  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err == null
          ? 'Unknown error'
          : String(err);

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const inner = extractPayload(parsed);
        if (inner.code !== 'DEVICE_IO_ERROR' || (parsed as Record<string, unknown>).code === 'DEVICE_IO_ERROR') {
          return inner;
        }
      }
    } catch {
      // Ignore JSON parse failure.
    }
  }

  const bracket = /^\[([A-Z0-9_]+)\]\s*(.*)$/s.exec(trimmed);
  if (bracket && isKnownErrorCode(bracket[1])) {
    return {
      code: bracket[1],
      message: bracket[2] || bracket[1],
      retryable: false,
    };
  }

  if (/SERVICE_OFFLINE|ECONNREFUSED|connection refused|daemon.*offline|service.*offline|后台未运行/i.test(trimmed)) {
    return {
      code: 'SERVICE_OFFLINE',
      message: trimmed,
      retryable: true,
    };
  }

  return {
    code: 'DEVICE_IO_ERROR',
    message: trimmed,
    retryable: false,
  };
}

export function formatError(err: unknown, t: Text): FormattedError {
  const payload = extractPayload(err);
  const details = payload.details ?? {};
  const formatter = ERROR_FORMATTERS[payload.code];
  const mapped = formatter(t, details, payload.message);
  const explicitRetryable =
    err && typeof err === 'object' && typeof (err as { retryable?: unknown }).retryable === 'boolean'
      ? (err as { retryable: boolean }).retryable
      : payload.retryable || mapped.defaultRetryable;

  return {
    code: payload.code,
    title: mapped.title,
    detail: mapped.detail,
    raw: payload.message || payload.code,
    retryable: explicitRetryable,
  };
}

/** 保留旧调用入口；有版本封装时由旧 daemon 返回 unhandled，不会先执行再迫使客户端重放。 */
import { dispatchHookLifecycle } from '@ledger-memory/core';
import { recordToolUsage } from './audit-stream.js';

export function dispatchUnifiedHook(rawEventName, payload = {}) {
  const event = rawEventName === 'HookLifecycleV5' ? payload.hookEventName : rawEventName;
  const result = dispatchHookLifecycle(event, payload, { audit: recordToolUsage });
  return { ...result, hookProtocol: 5 };
}

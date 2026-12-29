export class FlomoError extends Error {
  override readonly name: string = 'FlomoError';
}

export class FlomoAuthError extends FlomoError {
  override readonly name = 'FlomoAuthError';
}

export class FlomoArgumentError extends FlomoError {
  override readonly name = 'FlomoArgumentError';
}

export class FlomoApiError extends FlomoError {
  override readonly name: string = 'FlomoApiError';
}

export class FlomoNotFoundError extends FlomoApiError {
  override readonly name = 'FlomoNotFoundError';
}

export class FlomoFeatureError extends FlomoApiError {
  constructor(readonly code: 'pro_required' | 'max_required' | 'ai_disabled' | 'ai_unavailable', message: string) {
    super(message);
  }
}

export function featureRejection(message: unknown): FlomoFeatureError | undefined {
  if (typeof message !== 'string') return;
  if (/AI.{0,8}(?:已关闭|未开启|未启用|未开通|disabled)/i.test(message)) {
    return new FlomoFeatureError('ai_disabled', '请先在 flomo 设置中开启 AI 功能。');
  }
  const tier = /(?:需要|仅[限对]?|开通|升级|权限|require|only).{0,12}\b(MAX|PRO)\b/i.exec(message)
    ?? /\b(MAX|PRO)\b.{0,10}(?:会员|限定|专属|权益|only|required)/i.exec(message);
  if (tier) return tier[1].toUpperCase() === 'MAX'
    ? new FlomoFeatureError('max_required', '此功能需要 flomo MAX。')
    : new FlomoFeatureError('pro_required', '此功能需要 flomo PRO 或更高会员。');
}

export class FlomoInsightError extends FlomoApiError {
  constructor(readonly code: 'quota_unavailable' | 'quota_exhausted' | 'insufficient_memos' | 'insight_busy', message: string) {
    super(message);
  }
}

// Only classify explicit rejections. Never forward the upstream message to the agent.
export function insightRejection(message: unknown, code?: unknown): FlomoInsightError | undefined {
  if (code === -32 || code === '-32') return new FlomoInsightError('insight_busy', '已有洞察任务正在生成，请先查进度。');
  if (typeof message !== 'string') return;
  if (/(?:额度|次数).{0,10}(?:用完|用尽|不足|耗尽|上限)|quota.{0,8}(?:exhausted|exceeded)/i.test(message)) {
    return new FlomoInsightError('quota_exhausted', '洞察额度不足。');
  }
  if (/笔记(?:数量|数目|条数|数)?(?:不足|太少|不够)|not enough memos|too few memos|insufficient_memos/i.test(message)) {
    return new FlomoInsightError('insufficient_memos', '笔记不足，请核对范围和剩余额度。');
  }
}

export class FlomoEmptyError extends FlomoError {
  override readonly name = 'FlomoEmptyError';
}

export class FlomoNetworkError extends FlomoError {
  override readonly name: string = 'FlomoNetworkError';
}

export class FlomoTimeoutError extends FlomoNetworkError {
  override readonly name = 'FlomoTimeoutError';
}

export class FlomoWriteUnknownError extends FlomoError {
  override readonly name = 'FlomoWriteUnknownError';
}

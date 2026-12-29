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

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

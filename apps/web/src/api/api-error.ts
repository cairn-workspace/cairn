export class ApiError extends Error {
  hideServerText = false;

  constructor(
    readonly status: number,
    message: string,
    readonly reason?: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

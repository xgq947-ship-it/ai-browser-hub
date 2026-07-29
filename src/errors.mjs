export class HubError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.details = details
  }
}

export function asHubError(error) {
  if (error instanceof HubError) return error
  return new HubError('INTERNAL_ERROR', 'AI Browser Hub 内部错误。', error instanceof Error ? error.message : String(error))
}

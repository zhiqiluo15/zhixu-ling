export class ShellError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ShellError'
    this.code = code
  }
}

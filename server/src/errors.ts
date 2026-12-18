/** An error whose message (German) is shown to the user. */
export class UserError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message)
  }
}

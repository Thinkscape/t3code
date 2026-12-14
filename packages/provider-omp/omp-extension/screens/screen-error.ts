/**
 * Coded failure of a screen command (`get_settings_panel`, `apply_settings`, …). The socket server turns it into a
 * failed response carrying `code`; `details` names the offending fields.
 */
export type ScreenErrorCode = "stale_revision" | "invalid" | "not_found" | "unavailable";

export interface ScreenErrorDetail {
  /** Setting path, role, agent name, or document field the message is about. */
  path: string;
  message: string;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- omp extension code: it runs inside omp, without Effect.
export class ScreenError extends Error {
  readonly code: ScreenErrorCode;
  readonly details: readonly ScreenErrorDetail[];

  constructor(code: ScreenErrorCode, message: string, details: readonly ScreenErrorDetail[] = []) {
    super(message);
    this.name = "ScreenError";
    this.code = code;
    this.details = details;
  }
}

/** A screen command handler: decoded params in, success `data` out; coded failures throw {@link ScreenError}. */
export type ScreenHandler = (params: Record<string, unknown>) => Promise<unknown>;

export type ScreenHandlers = Record<string, ScreenHandler>;

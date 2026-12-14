/**
 * One switch pipeline for the session actions and the attach backfill.
 * Both must share it: a backfill's get_messages cannot run beside a switch.
 */
export const sessionSwitchGate = {
  path: null as string | null,
  timer: null as ReturnType<typeof setTimeout> | null,
  resolve: null as (() => void) | null,
  pipeline: Promise.resolve() as Promise<void>,
}

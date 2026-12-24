export const AGENT_IDLE_MS = 10 * 60 * 1000;

/** Satu timer per agent. Kegagalan menyimpan sesi dicoba ulang setelah jeda yang sama. */
export class IdleReaper {
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly reap: () => boolean) {}

  arm(): void {
    this.disarm();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.reap()) this.arm();
    }, AGENT_IDLE_MS);
    this.timer.unref?.();
  }

  disarm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

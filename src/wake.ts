// S-75 replaced the wake path (S-59's spill wait, S-60's relay, S-62's background waker; D-76 to
// D-78): Spill runs the agent and hands it the user's actions, so nothing listens or is woken. What
// is left is how an agent learns which kind it is, on the first line of its inbox.

// S-75: the first line of every spill_inbox reply.
export function inboxLine(env: Record<string, string | undefined> = process.env): string {
  if (env.SPILL_AGENT) return `Spill runs you (agent ${env.SPILL_AGENT}) and hands you each action the user takes. When you are done or need the user, end your turn; never wait or poll.`;
  return "Spill does not run this session, so nothing tells you when the user acts: call spill_inbox before each step and before you end your turn.";
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Recheck permission at dispatch. Scope checks or token refresh can yield
// after the caller's last check.
export function guardedSession(session, canWrite) {
  return {
    sub: session.sub,
    getTokenInfo: (...args) => session.getTokenInfo(...args),
    fetchHandler(...args) {
      if (!canWrite()) throw new Error('This confirmation ended before the write.');
      return session.fetchHandler(...args);
    },
  };
}

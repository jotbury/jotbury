/**
 * Runs `run` now if this tab can be seen, or else once, when it is looked at for the first time: a tab in the background
 * asks for what it needs to be a working page, and for the rest when somebody is there to read it. What `run` returns is
 * called at the end, like in an effect. The returned function ends it.
 */
export function whenSeen(run: () => () => void): () => void {
  if (!document.hidden) return run();
  let end = () => document.removeEventListener('visibilitychange', seen);
  const seen = () => {
    if (document.hidden) return;
    end();
    end = run();
  };
  document.addEventListener('visibilitychange', seen);
  return () => end();
}

/** Whether the last answer of /auth/me says that this server has no AI. Not known is not off. */
export const readAiOff = (me: Promise<{ aiOff?: boolean }>): Promise<boolean> =>
  me.then(
    (r) => r.aiOff === true,
    () => false,
  );

/** Whether an entry of the slash menu is offered: without AI, none of the ones that lead into it. */
export const aiAllowed = (slashId: string, aiOff: boolean): boolean => !aiOff || !(slashId === 'askAi' || slashId.startsWith('ai-'));

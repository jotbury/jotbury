import { useEffect, useState } from 'react';
import { readAiOff } from './ai-off.ts';
import { api } from './api.ts';

/** True once /auth/me has said that there is no AI here, so that nothing leads into it. */
export function useAiOff(): boolean {
  const [off, setOff] = useState(false);
  useEffect(() => {
    let live = true;
    void readAiOff(api.whoAmI()).then((answer) => live && setOff(answer));
    return () => {
      live = false;
    };
  }, []);
  return off;
}

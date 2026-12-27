import { createContext, useContext } from 'react';
export const MatchContext = createContext<string | null>(null);
export function useMatchId() {
  const id = useContext(MatchContext);
  if (!id) throw new Error('Match selection required');
  return id;
}

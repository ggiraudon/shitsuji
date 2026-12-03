import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

/** What a takeover request names; the browser is shown on the same desktop (S60). */
export type TakeoverSubject = 'desktop' | 'browser';

/** A `computer.request_takeover` or `browser.request_takeover` the chat has seen. */
export interface TakeoverRequest {
  subject: TakeoverSubject;
  /** The agent's own words; the chat card already labels them unverified. */
  reason?: string;
  /** When the chat saw the request, ISO 8601. */
  at?: string;
}

/** The tool names that ask the owner for the desktop (S55/S60). */
export function takeoverSubjectOf(toolName: string): TakeoverSubject | undefined {
  if (toolName === 'computer.request_takeover') return 'desktop';
  if (toolName === 'browser.request_takeover') return 'browser';
  return undefined;
}

/** True for either takeover tool, so a chat card can tell them from ordinary tools. */
export function isTakeoverTool(toolName: string): boolean {
  return takeoverSubjectOf(toolName) !== undefined;
}

interface ComputerActions {
  /** Open the Computer tab. `takeControl` puts the keyboard on Take control. */
  openComputer: (options?: { takeControl?: boolean }) => void;
  /** The latest takeover request the chat reported, if any. */
  request: TakeoverRequest | null;
  /** The chat calls this from its tool-event handler; the shell or a card can show Open Computer. */
  reportTakeoverRequest: (request: TakeoverRequest) => void;
  /** A card calls this once it has shown the request. */
  clearTakeoverRequest: () => void;
}

const ComputerActionsContext = createContext<ComputerActions | undefined>(undefined);

/**
 * Shared Computer actions (S67). The Chat tab owns its approval and takeover cards (S64), so this
 * stays out of it: a card calls `reportTakeoverRequest` from its tool-event handler and renders
 * **Open Computer** with `openComputer({ takeControl: true })`. The request state is also what a
 * shell-level banner can read without duplicating chat state.
 */
export function ComputerActionsProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [request, setRequest] = useState<TakeoverRequest | null>(null);

  const openComputer = useCallback(
    (options: { takeControl?: boolean } = {}) => {
      navigate(options.takeControl ? '/computer?take=1' : '/computer');
    },
    [navigate],
  );
  const reportTakeoverRequest = useCallback((next: TakeoverRequest) => setRequest(next), []);
  const clearTakeoverRequest = useCallback(() => setRequest(null), []);

  const value = useMemo(
    () => ({ openComputer, request, reportTakeoverRequest, clearTakeoverRequest }),
    [openComputer, request, reportTakeoverRequest, clearTakeoverRequest],
  );

  return (
    <ComputerActionsContext.Provider value={value}>{children}</ComputerActionsContext.Provider>
  );
}

/** The Computer actions; throws outside the provider, which App installs once. */
export function useComputerActions(): ComputerActions {
  const value = useContext(ComputerActionsContext);
  if (!value) throw new Error('useComputerActions must be used inside ComputerActionsProvider');
  return value;
}

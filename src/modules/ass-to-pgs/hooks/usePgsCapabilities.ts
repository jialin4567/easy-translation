'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchPgsCapabilities, PgsApiError } from '../lib/api';
import type { PgsCapabilities } from '../lib/api';

export type CapabilityStatus = 'loading' | 'ready' | 'error';
export type CapabilityFailureKind = 'fetch-failed' | 'not-found';

export interface PgsCapabilitiesState {
  status: CapabilityStatus;
  data: PgsCapabilities | null;
  failureKind: CapabilityFailureKind | null;
  message: string | null;
}

const INITIAL_STATE: PgsCapabilitiesState = {
  status: 'loading',
  data: null,
  failureKind: null,
  message: null,
};

function describeFailure(error: unknown): { kind: CapabilityFailureKind; message: string } {
  if (error instanceof PgsApiError && error.status === 404) {
    return { kind: 'not-found', message: error.message };
  }
  if (error instanceof Error) return { kind: 'fetch-failed', message: error.message };
  return { kind: 'fetch-failed', message: String(error) };
}

/** 拉取 /api/pgs/capabilities；retry 会重新进入 loading 并重新请求。 */
export function usePgsCapabilities() {
  const [state, setState] = useState<PgsCapabilitiesState>(INITIAL_STATE);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    void (async () => {
      try {
        const data = await fetchPgsCapabilities(controller.signal);
        if (cancelled) return;
        setState({ status: 'ready', data, failureKind: null, message: null });
      } catch (error) {
        if (cancelled || controller.signal.aborted) return;
        const failure = describeFailure(error);
        setState({
          status: 'error',
          data: null,
          failureKind: failure.kind,
          message: failure.message,
        });
      } finally {
        if (!cancelled) {
          retryingRef.current = false;
          setRetrying(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [attempt]);

  const retry = useCallback(() => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setState((prev) => ({ ...prev, status: 'loading', message: null, failureKind: null }));
    setAttempt((value) => value + 1);
  }, []);

  return { ...state, retrying, retry };
}
